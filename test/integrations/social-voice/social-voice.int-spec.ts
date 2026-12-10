import {
  describe,
  test,
  expect,
  beforeAll,
  beforeEach,
  afterEach,
  afterAll,
  jest,
} from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { InternalServerErrorException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import Redis from 'ioredis';
import { JwtGuard } from '../../../src/common/guards/jwt.guard';
import { RolesGuard } from '../../../src/common/guards/roles.guard';
import { REDIS_CLIENT } from '../../../src/modules/redis/provider/redis.provider';
import { SocialVoiceController } from '../../../src/modules/social-comms/social-comms-voice.controller';
import { SocialRealtimeKitService } from '../../../src/modules/social-comms/social-realtimekit.service';
import { SocialVoiceService } from '../../../src/modules/social-comms/social-voice.service';
import { JoinVoiceRoomDto } from '../../../src/modules/social-comms/dto/social-voice.dto';

/**
 * Integration test: real controller + real SocialVoiceService + real Redis.
 * Only the Cloudflare RealtimeKit client is mocked, so nothing here ever
 * calls Cloudflare. Set REDIS_URL to a disposable Redis (defaults to
 * redis://localhost:6379). Every test uses random ocean coordinates, and the
 * keys it touches are deleted afterwards.
 */

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
const ROOM_TTL = 15 * 60;

const roomKey = (geohash: string) => `social:voice:room:${geohash}`;
const lockKey = (geohash: string) => `social:voice:lock:${geohash}`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('Social voice join flow (integration)', () => {
  let moduleRef: TestingModule;
  let controller: SocialVoiceController;
  let redis: Redis;

  let mockKit: {
    createMeeting: jest.Mock<SocialRealtimeKitService['createMeeting']>;
    generateParticipantToken: jest.Mock<
      SocialRealtimeKitService['generateParticipantToken']
    >;
  };

  const touchedGeohashes = new Set<string>();

  /** Random point in the Pacific so tests never share a ~1km geohash cell. */
  const randomCoords = () => ({
    latitude: Math.random() * 20 - 10,
    longitude: -170 + Math.random() * 10,
  });

  const dtoFor = (
    coords: { latitude: number; longitude: number },
    displayName = 'Juan Dela Cruz',
  ): JoinVoiceRoomDto => ({ ...coords, displayName });

  const join = async (dto: JoinVoiceRoomDto, userId: string = randomUUID()) => {
    const room = await controller.join(userId, dto);
    touchedGeohashes.add(room.geohash);
    return room;
  };

  beforeAll(async () => {
    redis = new Redis(REDIS_URL);
    mockKit = {
      createMeeting: jest.fn<SocialRealtimeKitService['createMeeting']>(),
      generateParticipantToken:
        jest.fn<SocialRealtimeKitService['generateParticipantToken']>(),
    };

    moduleRef = await Test.createTestingModule({
      controllers: [SocialVoiceController],
      providers: [
        SocialVoiceService,
        { provide: REDIS_CLIENT, useValue: redis },
        { provide: SocialRealtimeKitService, useValue: mockKit },
      ],
    })
      .overrideGuard(JwtGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(RolesGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = moduleRef.get(SocialVoiceController);
  }, 30_000);

  beforeEach(() => {
    mockKit.createMeeting
      .mockReset()
      .mockImplementation(() => Promise.resolve(`meeting-${randomUUID()}`));
    mockKit.generateParticipantToken
      .mockReset()
      .mockImplementation((meetingId, userId) =>
        Promise.resolve(`token:${meetingId}:${userId}`),
      );
  });

  afterEach(async () => {
    const keys = [...touchedGeohashes].flatMap((gh) => [
      roomKey(gh),
      lockKey(gh),
    ]);
    if (keys.length > 0) await redis.del(...keys);
    touchedGeohashes.clear();
  });

  afterAll(async () => {
    await redis.quit();
    await moduleRef.close();
  });

  test('first join creates a meeting, stores it in Redis with a TTL and releases the lock', async () => {
    const userId = randomUUID();

    const room = await join(dtoFor(randomCoords(), 'Maria Santos'), userId);

    expect(room.geohash).toMatch(/^[0-9b-hjkmnp-z]{6}$/);
    expect(mockKit.createMeeting).toHaveBeenCalledTimes(1);
    expect(mockKit.createMeeting).toHaveBeenCalledWith(
      `Proximity Radio - ${room.geohash}`,
    );
    expect(mockKit.generateParticipantToken).toHaveBeenCalledWith(
      room.meetingId,
      userId,
      'Maria Santos',
    );
    expect(room.authToken).toBe(`token:${room.meetingId}:${userId}`);

    expect(await redis.get(roomKey(room.geohash))).toBe(room.meetingId);
    const ttl = await redis.ttl(roomKey(room.geohash));
    expect(ttl).toBeGreaterThan(ROOM_TTL - 10);
    expect(ttl).toBeLessThanOrEqual(ROOM_TTL);
    expect(await redis.exists(lockKey(room.geohash))).toBe(0);
  });

  test('a second driver in the same cell reuses the meeting but gets their own token', async () => {
    const dto = dtoFor(randomCoords());
    const userA = randomUUID();
    const userB = randomUUID();

    const roomA = await join(dto, userA);
    const roomB = await join({ ...dto, displayName: 'Pedro Reyes' }, userB);

    expect(roomB.geohash).toBe(roomA.geohash);
    expect(roomB.meetingId).toBe(roomA.meetingId);
    expect(mockKit.createMeeting).toHaveBeenCalledTimes(1);
    expect(roomB.authToken).not.toBe(roomA.authToken);
    expect(mockKit.generateParticipantToken).toHaveBeenLastCalledWith(
      roomA.meetingId,
      userB,
      'Pedro Reyes',
    );
  });

  test('joining an existing room refreshes its TTL', async () => {
    const dto = dtoFor(randomCoords());
    const first = await join(dto);
    await redis.expire(roomKey(first.geohash), 60);
    expect(await redis.ttl(roomKey(first.geohash))).toBeLessThanOrEqual(60);

    await join(dto);

    expect(await redis.ttl(roomKey(first.geohash))).toBeGreaterThan(
      ROOM_TTL - 10,
    );
    expect(mockKit.createMeeting).toHaveBeenCalledTimes(1);
  });

  test('drivers in different cells get different rooms', async () => {
    const coordsA = randomCoords();
    const coordsB = { ...coordsA, longitude: coordsA.longitude + 2 };

    const roomA = await join(dtoFor(coordsA));
    const roomB = await join(dtoFor(coordsB));

    expect(roomB.geohash).not.toBe(roomA.geohash);
    expect(roomB.meetingId).not.toBe(roomA.meetingId);
    expect(mockKit.createMeeting).toHaveBeenCalledTimes(2);
  });

  test('concurrent joins to a new cell create exactly one meeting', async () => {
    mockKit.createMeeting.mockImplementation(async () => {
      await sleep(100); // slower than the lock check, faster than the 500ms wait
      return `meeting-${randomUUID()}`;
    });
    const dto = dtoFor(randomCoords());

    const rooms = await Promise.all(Array.from({ length: 5 }, () => join(dto)));

    expect(mockKit.createMeeting).toHaveBeenCalledTimes(1);
    expect(new Set(rooms.map((r) => r.meetingId)).size).toBe(1);
    expect(new Set(rooms.map((r) => r.authToken)).size).toBe(5);
    expect(await redis.exists(lockKey(rooms[0].geohash))).toBe(0);
  }, 10_000);

  test('releases the lock when meeting creation fails so a retry succeeds', async () => {
    const dto = dtoFor(randomCoords());
    const probe = await join(dto); // learn the geohash, then reset the cell
    await redis.del(roomKey(probe.geohash));
    mockKit.createMeeting.mockRejectedValueOnce(
      new InternalServerErrorException(
        'Failed to initialize social voice channel',
      ),
    );

    await expect(controller.join(randomUUID(), dto)).rejects.toThrow(
      'Failed to initialize social voice channel',
    );
    expect(await redis.exists(lockKey(probe.geohash))).toBe(0);
    expect(await redis.exists(roomKey(probe.geohash))).toBe(0);

    const retry = await join(dto);
    expect(await redis.get(roomKey(probe.geohash))).toBe(retry.meetingId);
  });

  test('fails when another instance holds the lock and never publishes a room', async () => {
    const dto = dtoFor(randomCoords());
    const probe = await join(dto); // learn the geohash for this cell
    await redis.del(roomKey(probe.geohash));
    await redis.set(lockKey(probe.geohash), '1', 'EX', 5); // simulate a peer mid-creation
    mockKit.createMeeting.mockClear();

    await expect(controller.join(randomUUID(), dto)).rejects.toThrow(
      'Failed to create voice room. Please try again.',
    );

    expect(mockKit.createMeeting).not.toHaveBeenCalled();
  }, 10_000);

  test('keeps the room in Redis when token generation fails', async () => {
    const dto = dtoFor(randomCoords());
    mockKit.generateParticipantToken.mockRejectedValueOnce(
      new InternalServerErrorException('Failed to join social voice channel'),
    );
    const firstUser = randomUUID();

    const outcome = controller.join(firstUser, dto);
    await expect(outcome).rejects.toThrow(
      'Failed to join social voice channel',
    );

    // The meeting was created before the token call failed, so the next
    // driver in the cell reuses it instead of creating a second one.
    const retry = await join(dto);
    expect(mockKit.createMeeting).toHaveBeenCalledTimes(1);
    expect(await redis.get(roomKey(retry.geohash))).toBe(retry.meetingId);
  });

  test('creates a fresh meeting once the previous room has expired', async () => {
    const dto = dtoFor(randomCoords());
    const first = await join(dto);
    await redis.pexpire(roomKey(first.geohash), 50);
    await sleep(150);

    const second = await join(dto);

    expect(second.geohash).toBe(first.geohash);
    expect(second.meetingId).not.toBe(first.meetingId);
    expect(mockKit.createMeeting).toHaveBeenCalledTimes(2);
  });
});
