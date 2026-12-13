import {
  describe,
  test,
  expect,
  beforeEach,
  afterEach,
  afterAll,
  jest,
} from '@jest/globals';
import { InternalServerErrorException, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { Redis } from 'ioredis';
import type { Namespace, Socket } from 'socket.io';
import { SocialVoiceController } from './social-comms-voice.controller';
import { SocialVoiceService } from './social-voice.service';
import { SocialRealtimeKitService } from './social-realtimekit.service';
import { SocialVoiceGateway } from './social-voice.gateway';
import { JoinVoiceRoomDto, VoiceRoomResponseDto } from './dto/social-voice.dto';
import type { IncidentCreatedEvent } from '../incidents/events/incident-events';

const USER_ID = '11111111-1111-4111-8111-111111111111';

const silenceLogger = () => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
};

// ---------------------------------------------------------------------------
// DTO validation
// ---------------------------------------------------------------------------
describe('JoinVoiceRoomDto', () => {
  const errorsFor = (plain: Record<string, unknown>) =>
    validate(plainToInstance(JoinVoiceRoomDto, plain));

  test('accepts a valid payload', async () => {
    const errors = await errorsFor({
      latitude: 14.676,
      longitude: 121.0437,
      displayName: 'Juan Dela Cruz',
    });
    expect(errors).toHaveLength(0);
  });

  test.each([
    [
      'latitude above 90',
      { latitude: 91, longitude: 121, displayName: 'J' },
      'latitude',
    ],
    [
      'latitude below -90',
      { latitude: -91, longitude: 121, displayName: 'J' },
      'latitude',
    ],
    [
      'longitude above 180',
      { latitude: 14, longitude: 181, displayName: 'J' },
      'longitude',
    ],
    [
      'longitude below -180',
      { latitude: 14, longitude: -181, displayName: 'J' },
      'longitude',
    ],
    [
      'empty displayName',
      { latitude: 14, longitude: 121, displayName: '' },
      'displayName',
    ],
    ['missing displayName', { latitude: 14, longitude: 121 }, 'displayName'],
    [
      'non-string displayName',
      { latitude: 14, longitude: 121, displayName: 42 },
      'displayName',
    ],
    ['missing coordinates', { displayName: 'J' }, 'latitude'],
  ])('rejects %s', async (_label, payload, property) => {
    const errors = await errorsFor(payload);
    expect(errors.map((e) => e.property)).toContain(property);
  });
});

// ---------------------------------------------------------------------------
// Controller
// ---------------------------------------------------------------------------
describe('SocialVoiceController', () => {
  let controller: SocialVoiceController;
  let mockService: {
    joinProximityVoice: jest.Mock<SocialVoiceService['joinProximityVoice']>;
  };

  const dto: JoinVoiceRoomDto = {
    latitude: 14.676,
    longitude: 121.0437,
    displayName: 'Juan Dela Cruz',
  };

  beforeEach(() => {
    mockService = {
      joinProximityVoice: jest.fn<SocialVoiceService['joinProximityVoice']>(),
    };
    controller = new SocialVoiceController(
      mockService as unknown as SocialVoiceService,
    );
  });

  test('join delegates to the service with the user id and dto', async () => {
    const room: VoiceRoomResponseDto = {
      geohash: 'wdw56r',
      meetingId: 'meeting-1',
      authToken: 'token-1',
    };
    mockService.joinProximityVoice.mockResolvedValue(room);

    const result = await controller.join(USER_ID, dto);

    expect(mockService.joinProximityVoice).toHaveBeenCalledWith(USER_ID, dto);
    expect(result).toEqual(room);
  });

  test('join propagates service errors', async () => {
    mockService.joinProximityVoice.mockRejectedValue(new Error('boom'));

    await expect(controller.join(USER_ID, dto)).rejects.toThrow('boom');
  });
});

// ---------------------------------------------------------------------------
// SocialVoiceService
// ---------------------------------------------------------------------------
describe('SocialVoiceService', () => {
  let service: SocialVoiceService;
  let mockRedis: {
    get: jest.Mock<(key: string) => Promise<string | null>>;
    set: jest.Mock<(...args: unknown[]) => Promise<string | null>>;
    del: jest.Mock<(key: string) => Promise<number>>;
    expire: jest.Mock<(key: string, seconds: number) => Promise<number>>;
  };
  let mockKit: {
    createMeeting: jest.Mock<SocialRealtimeKitService['createMeeting']>;
    generateParticipantToken: jest.Mock<
      SocialRealtimeKitService['generateParticipantToken']
    >;
  };

  // Known geohash vector (Wikipedia): 57.64911, 10.40744 -> "u4pruydqqvj"
  const dto: JoinVoiceRoomDto = {
    latitude: 57.64911,
    longitude: 10.40744,
    displayName: 'Juan Dela Cruz',
  };
  const GEOHASH = 'u4pruy';
  const ROOM_KEY = `social:voice:room:${GEOHASH}`;
  const LOCK_KEY = `social:voice:lock:${GEOHASH}`;

  beforeEach(() => {
    silenceLogger();

    mockRedis = {
      get: jest.fn<(key: string) => Promise<string | null>>(),
      set: jest
        .fn<(...args: unknown[]) => Promise<string | null>>()
        .mockResolvedValue('OK'),
      del: jest.fn<(key: string) => Promise<number>>().mockResolvedValue(1),
      expire: jest
        .fn<(key: string, seconds: number) => Promise<number>>()
        .mockResolvedValue(1),
    };
    mockKit = {
      createMeeting: jest
        .fn<SocialRealtimeKitService['createMeeting']>()
        .mockResolvedValue('meeting-new'),
      generateParticipantToken: jest
        .fn<SocialRealtimeKitService['generateParticipantToken']>()
        .mockResolvedValue('auth-token'),
    };

    service = new SocialVoiceService(
      mockRedis as unknown as Redis,
      mockKit as unknown as SocialRealtimeKitService,
    );
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('geohash', () => {
    test('encodes coordinates to a 6-character geohash used in the redis key', async () => {
      mockRedis.get.mockResolvedValue('meeting-existing');

      const result = await service.joinProximityVoice(USER_ID, dto);

      expect(result.geohash).toBe(GEOHASH);
      expect(mockRedis.get).toHaveBeenCalledWith(ROOM_KEY);
    });

    test('encodes southern/western hemisphere coordinates', async () => {
      mockRedis.get.mockResolvedValue('meeting-existing');

      // 42.6, -5.6 -> "ezs42e..."
      const result = await service.joinProximityVoice(USER_ID, {
        ...dto,
        latitude: 42.6,
        longitude: -5.6,
      });

      expect(result.geohash).toBe('ezs42e');
    });

    test('encodes the Quezon City sample coordinates', async () => {
      mockRedis.get.mockResolvedValue('meeting-existing');

      const result = await service.joinProximityVoice(USER_ID, {
        ...dto,
        latitude: 14.676,
        longitude: 121.0437,
      });

      expect(result.geohash).toBe('wdw56r');
    });

    test('nearby points in the same cell share a room key', async () => {
      mockRedis.get.mockResolvedValue('meeting-existing');

      const a = await service.joinProximityVoice(USER_ID, dto);
      const b = await service.joinProximityVoice(USER_ID, {
        ...dto,
        latitude: dto.latitude + 0.0001,
        longitude: dto.longitude + 0.0001,
      });

      expect(a.geohash).toBe(b.geohash);
    });
  });

  describe('when the room already exists', () => {
    beforeEach(() => {
      mockRedis.get.mockResolvedValue('meeting-existing');
    });

    test('reuses the meeting and refreshes the 15 minute TTL', async () => {
      const result = await service.joinProximityVoice(USER_ID, dto);

      expect(mockRedis.expire).toHaveBeenCalledWith(ROOM_KEY, 15 * 60);
      expect(mockKit.createMeeting).not.toHaveBeenCalled();
      expect(mockRedis.set).not.toHaveBeenCalled();
      expect(result.meetingId).toBe('meeting-existing');
    });

    test('generates a participant token for the user and display name', async () => {
      const result = await service.joinProximityVoice(USER_ID, dto);

      expect(mockKit.generateParticipantToken).toHaveBeenCalledWith(
        'meeting-existing',
        USER_ID,
        'Juan Dela Cruz',
      );
      expect(result).toEqual({
        geohash: GEOHASH,
        meetingId: 'meeting-existing',
        authToken: 'auth-token',
      });
    });

    test('propagates token generation failures', async () => {
      mockKit.generateParticipantToken.mockRejectedValue(
        new InternalServerErrorException('Failed to join social voice channel'),
      );

      await expect(service.joinProximityVoice(USER_ID, dto)).rejects.toThrow(
        'Failed to join social voice channel',
      );
    });
  });

  describe('when the room does not exist and the lock is acquired', () => {
    beforeEach(() => {
      mockRedis.get.mockResolvedValue(null);
    });

    test('creates the meeting, stores it with a TTL and releases the lock', async () => {
      const result = await service.joinProximityVoice(USER_ID, dto);

      expect(mockRedis.set).toHaveBeenNthCalledWith(
        1,
        LOCK_KEY,
        '1',
        'EX',
        5,
        'NX',
      );
      expect(mockKit.createMeeting).toHaveBeenCalledWith(
        `Proximity Radio - ${GEOHASH}`,
      );
      expect(mockRedis.set).toHaveBeenNthCalledWith(
        2,
        ROOM_KEY,
        'meeting-new',
        'EX',
        15 * 60,
      );
      expect(mockRedis.del).toHaveBeenCalledWith(LOCK_KEY);
      expect(mockRedis.expire).not.toHaveBeenCalled();
      expect(result).toEqual({
        geohash: GEOHASH,
        meetingId: 'meeting-new',
        authToken: 'auth-token',
      });
    });

    test('releases the lock and stores nothing when meeting creation fails', async () => {
      mockKit.createMeeting.mockRejectedValue(
        new InternalServerErrorException(
          'Failed to initialize social voice channel',
        ),
      );

      await expect(service.joinProximityVoice(USER_ID, dto)).rejects.toThrow(
        'Failed to initialize social voice channel',
      );

      expect(mockRedis.del).toHaveBeenCalledWith(LOCK_KEY);
      expect(mockRedis.set).toHaveBeenCalledTimes(1); // lock only, no room key
      expect(mockKit.generateParticipantToken).not.toHaveBeenCalled();
    });
  });

  describe('when another request holds the creation lock', () => {
    beforeEach(() => {
      jest.useFakeTimers();
      mockRedis.set.mockResolvedValue(null); // lock NOT acquired
    });

    test('waits 500ms, then joins the meeting the other request created', async () => {
      mockRedis.get
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce('meeting-from-peer');

      const promise = service.joinProximityVoice(USER_ID, dto);
      await jest.advanceTimersByTimeAsync(500);
      const result = await promise;

      expect(mockRedis.get).toHaveBeenCalledTimes(2);
      expect(mockKit.createMeeting).not.toHaveBeenCalled();
      expect(mockRedis.del).not.toHaveBeenCalled(); // never owned the lock
      expect(mockKit.generateParticipantToken).toHaveBeenCalledWith(
        'meeting-from-peer',
        USER_ID,
        'Juan Dela Cruz',
      );
      expect(result.meetingId).toBe('meeting-from-peer');
    });

    test('does not resolve before the 500ms wait has elapsed', async () => {
      mockRedis.get
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce('meeting-from-peer');
      const settled = jest.fn();

      const promise = service.joinProximityVoice(USER_ID, dto).then(settled);
      await jest.advanceTimersByTimeAsync(499);
      expect(settled).not.toHaveBeenCalled();

      await jest.advanceTimersByTimeAsync(1);
      await promise;
      expect(settled).toHaveBeenCalledTimes(1);
    });

    test('throws when the room is still missing after waiting', async () => {
      mockRedis.get.mockResolvedValue(null);

      const assertion = expect(
        service.joinProximityVoice(USER_ID, dto),
      ).rejects.toThrow('Failed to create voice room. Please try again.');
      await jest.advanceTimersByTimeAsync(500);

      await assertion;
      expect(mockKit.generateParticipantToken).not.toHaveBeenCalled();
    });
  });
});

// ---------------------------------------------------------------------------
// SocialRealtimeKitService
// ---------------------------------------------------------------------------
describe('SocialRealtimeKitService', () => {
  const originalFetch = globalThis.fetch;
  const mockFetch = jest.fn<typeof fetch>();

  const configValues: Record<string, string> = {
    CLOUDFLARE_ACCOUNT_ID: 'acc-1',
    CLOUDFLARE_SOCIAL_REALTIME_APP_ID: 'app-1',
    CLOUDFLARE_SOCIAL_REALTIME_API_TOKEN: 'cf-token',
  };
  const BASE_URL =
    'https://api.cloudflare.com/client/v4/accounts/acc-1/realtime/kit/app-1';

  let service: SocialRealtimeKitService;

  const jsonResponse = (body: unknown, ok = true): Response =>
    ({ ok, json: () => Promise.resolve(body) }) as unknown as Response;

  const makeConfig = (values: Record<string, string> = configValues) =>
    ({
      getOrThrow: jest.fn<(key: string) => string>((key) => {
        const value = values[key];
        if (value === undefined) throw new Error(`Missing config: ${key}`);
        return value;
      }),
    }) as unknown as ConfigService;

  beforeEach(() => {
    silenceLogger();
    mockFetch.mockReset();
    globalThis.fetch = mockFetch;
    service = new SocialRealtimeKitService(makeConfig());
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  test('throws on construction when required config is missing', () => {
    expect(
      () =>
        new SocialRealtimeKitService(
          makeConfig({ CLOUDFLARE_ACCOUNT_ID: 'acc-1' }),
        ),
    ).toThrow('Missing config');
  });

  describe('createMeeting', () => {
    test('posts the title to the meetings endpoint and returns the id', async () => {
      mockFetch.mockResolvedValue(
        jsonResponse({ success: true, data: { id: 'meeting-123' } }),
      );

      const id = await service.createMeeting('Proximity Radio - wdw56r');

      expect(id).toBe('meeting-123');
      expect(mockFetch).toHaveBeenCalledWith(`${BASE_URL}/meetings`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer cf-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ title: 'Proximity Radio - wdw56r' }),
      });
    });

    test.each([
      [
        'HTTP error status',
        jsonResponse({ success: true, data: { id: 'x' } }, false),
      ],
      ['success = false', jsonResponse({ success: false, data: { id: 'x' } })],
      ['missing id', jsonResponse({ success: true, data: {} })],
      ['missing data', jsonResponse({ success: true })],
    ])(
      'throws InternalServerErrorException on %s',
      async (_label, response) => {
        mockFetch.mockResolvedValue(response);

        await expect(service.createMeeting('title')).rejects.toThrow(
          new InternalServerErrorException(
            'Failed to initialize social voice channel',
          ),
        );
      },
    );

    test('maps network failures to "provider unreachable"', async () => {
      mockFetch.mockRejectedValue(new TypeError('fetch failed'));

      await expect(service.createMeeting('title')).rejects.toThrow(
        'Voice provider is currently unreachable',
      );
    });
  });

  describe('generateParticipantToken', () => {
    test('posts the participant to the meeting and returns the token', async () => {
      mockFetch.mockResolvedValue(
        jsonResponse({ success: true, data: { token: 'participant-token' } }),
      );

      const token = await service.generateParticipantToken(
        'meeting-123',
        USER_ID,
        'Juan Dela Cruz',
      );

      expect(token).toBe('participant-token');
      expect(mockFetch).toHaveBeenCalledWith(
        `${BASE_URL}/meetings/meeting-123/participants`,
        {
          method: 'POST',
          headers: {
            Authorization: 'Bearer cf-token',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            name: 'Juan Dela Cruz',
            preset_name: 'voice_preset',
            custom_participant_id: USER_ID,
          }),
        },
      );
    });

    test.each([
      [
        'HTTP error status',
        jsonResponse({ success: true, data: { token: 't' } }, false),
      ],
      [
        'success = false',
        jsonResponse({ success: false, data: { token: 't' } }),
      ],
      ['missing token', jsonResponse({ success: true, data: {} })],
    ])(
      'throws InternalServerErrorException on %s',
      async (_label, response) => {
        mockFetch.mockResolvedValue(response);

        await expect(
          service.generateParticipantToken('m', USER_ID, 'Juan'),
        ).rejects.toThrow(
          new InternalServerErrorException(
            'Failed to join social voice channel',
          ),
        );
      },
    );

    test('maps network failures to "provider unreachable"', async () => {
      mockFetch.mockRejectedValue(new TypeError('fetch failed'));

      await expect(
        service.generateParticipantToken('m', USER_ID, 'Juan'),
      ).rejects.toThrow('Voice provider is currently unreachable');
    });
  });
});

// ---------------------------------------------------------------------------
// SocialVoiceGateway
// ---------------------------------------------------------------------------
describe('SocialVoiceGateway', () => {
  type Middleware = (socket: Socket, next: (err?: Error) => void) => void;

  interface FakeSocketOptions {
    auth?: Record<string, unknown>;
    headers?: Record<string, string>;
    query?: Record<string, unknown>;
    data?: Record<string, unknown>;
  }

  const makeSocket = (opts: FakeSocketOptions = {}) => {
    const roomEmit = jest.fn<(event: string, payload: unknown) => boolean>();
    const socket = {
      handshake: {
        auth: opts.auth ?? {},
        headers: opts.headers ?? {},
        query: opts.query ?? {},
      },
      data: { ...(opts.data ?? {}) } as Record<string, unknown>,
      join: jest.fn<(room: string) => void>(),
      emit: jest.fn<(event: string, payload: unknown) => boolean>(),
      disconnect: jest.fn<(close?: boolean) => void>(),
      to: jest.fn<(room: string) => { emit: typeof roomEmit }>(() => ({
        emit: roomEmit,
      })),
    };
    return { socket, roomEmit, asSocket: socket as unknown as Socket };
  };

  let gateway: SocialVoiceGateway;
  let mockJwt: {
    verifyAsync: jest.Mock<
      (token: string, opts: unknown) => Promise<{ sub: string; role: string }>
    >;
  };
  let mockConfig: { getOrThrow: jest.Mock<(key: string) => string> };

  /**
   * Installs a fake server that provides both `adapter.rooms` (used by
   * handleConnection) and `sockets` (used by handleIncidentCreated).
   * Tests that only care about one can pass defaults for the other.
   */
  const installServer = (
    rooms: Map<string, Set<string>> = new Map(),
    sockets: Map<string, Socket> = new Map(),
  ) => {
    (gateway as unknown as { server: unknown }).server = {
      adapter: { rooms },
      sockets,
    };
  };

  beforeEach(() => {
    silenceLogger();
    mockJwt = {
      verifyAsync: jest
        .fn<
          (
            token: string,
            opts: unknown,
          ) => Promise<{ sub: string; role: string }>
        >()
        .mockResolvedValue({ sub: USER_ID, role: 'driver' }),
    };
    mockConfig = {
      getOrThrow: jest
        .fn<(key: string) => string>()
        .mockReturnValue('test-secret'),
    };
    gateway = new SocialVoiceGateway(
      mockJwt as unknown as JwtService,
      mockConfig as unknown as ConfigService,
    );
    installServer();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('handshake middleware', () => {
    let middleware: Middleware;

    const runHandshake = (socket: Socket) =>
      new Promise<Error | undefined>((resolve) => middleware(socket, resolve));

    beforeEach(() => {
      const use = jest.fn<(fn: Middleware) => void>();
      gateway.afterInit({ use } as unknown as Namespace);
      expect(use).toHaveBeenCalledTimes(1);
      middleware = use.mock.calls[0][0];
    });

    const validQuery = { geohash: 'wdw56r', displayName: 'Juan Dela Cruz' };

    test('accepts a token from handshake.auth and attaches user data', async () => {
      const { socket, asSocket } = makeSocket({
        auth: { token: 'jwt-token' },
        query: validQuery,
      });

      const error = await runHandshake(asSocket);

      expect(error).toBeUndefined();
      expect(mockConfig.getOrThrow).toHaveBeenCalledWith('JWT_SECRET');
      expect(mockJwt.verifyAsync).toHaveBeenCalledWith('jwt-token', {
        secret: 'test-secret',
      });
      expect(socket.data).toEqual({
        userId: USER_ID,
        role: 'driver',
        geohash: 'wdw56r',
        displayName: 'Juan Dela Cruz',
      });
    });

    test('accepts a Bearer token from the Authorization header', async () => {
      const { asSocket } = makeSocket({
        headers: { authorization: 'Bearer header-token' },
        query: validQuery,
      });

      const error = await runHandshake(asSocket);

      expect(error).toBeUndefined();
      expect(mockJwt.verifyAsync).toHaveBeenCalledWith('header-token', {
        secret: 'test-secret',
      });
    });

    test('falls back to the header when auth.token is not a string', async () => {
      const { asSocket } = makeSocket({
        auth: { token: 12345 },
        headers: { authorization: 'Bearer header-token' },
        query: validQuery,
      });

      await runHandshake(asSocket);

      expect(mockJwt.verifyAsync).toHaveBeenCalledWith('header-token', {
        secret: 'test-secret',
      });
    });

    test('prefers auth.token over the Authorization header', async () => {
      const { asSocket } = makeSocket({
        auth: { token: 'auth-token' },
        headers: { authorization: 'Bearer header-token' },
        query: validQuery,
      });

      await runHandshake(asSocket);

      expect(mockJwt.verifyAsync).toHaveBeenCalledWith('auth-token', {
        secret: 'test-secret',
      });
    });

    test.each([
      ['no token at all', {}, {}],
      ['a non-Bearer scheme', {}, { authorization: 'Basic abc123' }],
      ['a malformed Authorization header', {}, { authorization: 'Bearer' }],
    ])('rejects with "unauthorized" for %s', async (_label, auth, headers) => {
      const { socket, asSocket } = makeSocket({
        auth,
        headers,
        query: validQuery,
      });

      const error = await runHandshake(asSocket);

      expect(error?.message).toBe('unauthorized');
      expect(mockJwt.verifyAsync).not.toHaveBeenCalled();
      expect(socket.data).toEqual({});
    });

    test('rejects with "unauthorized" when the JWT is invalid', async () => {
      mockJwt.verifyAsync.mockRejectedValue(new Error('jwt expired'));
      const { socket, asSocket } = makeSocket({
        auth: { token: 'expired' },
        query: validQuery,
      });

      const error = await runHandshake(asSocket);

      expect(error?.message).toBe('unauthorized');
      expect(socket.data).toEqual({});
    });

    test.each(['responder', 'admin', 'super'])(
      'rejects non-driver role %s with "unauthorized"',
      async (role) => {
        mockJwt.verifyAsync.mockResolvedValue({ sub: USER_ID, role });
        const { socket, asSocket } = makeSocket({
          auth: { token: 'jwt-token' },
          query: validQuery,
        });

        const error = await runHandshake(asSocket);

        expect(error?.message).toBe('unauthorized');
        expect(socket.data).toEqual({});
      },
    );

    test.each([
      ['missing geohash', { displayName: 'Juan' }],
      ['empty geohash', { geohash: '', displayName: 'Juan' }],
      ['array geohash', { geohash: ['a', 'b'], displayName: 'Juan' }],
      ['missing displayName', { geohash: 'wdw56r' }],
      ['empty displayName', { geohash: 'wdw56r', displayName: '' }],
    ])('rejects with "unauthorized" for %s', async (_label, query) => {
      const { socket, asSocket } = makeSocket({
        auth: { token: 'jwt-token' },
        query,
      });

      const error = await runHandshake(asSocket);

      expect(error?.message).toBe('unauthorized');
      expect(socket.data).toEqual({});
    });
  });

  describe('handleConnection', () => {
    const ROOM = 'social:voice:wdw56r';
    const connectedData = {
      userId: USER_ID,
      role: 'driver',
      geohash: 'wdw56r',
      displayName: 'Juan Dela Cruz',
    };

    test.each([
      ['userId', { geohash: 'wdw56r' }],
      ['geohash', { userId: USER_ID }],
    ])('disconnects sockets that are missing %s', (_label, data) => {
      const { socket, asSocket } = makeSocket({ data });

      gateway.handleConnection(asSocket);

      expect(socket.disconnect).toHaveBeenCalledWith(true);
      expect(socket.join).not.toHaveBeenCalled();
      expect(socket.emit).not.toHaveBeenCalled();
    });

    test('joins the geohash room, notifies peers and sends the room state', () => {
      installServer(
        new Map([[ROOM, new Set(['socket-a', 'socket-b', 'socket-c'])]]),
      );
      const { socket, roomEmit, asSocket } = makeSocket({
        data: connectedData,
      });

      gateway.handleConnection(asSocket);

      expect(socket.join).toHaveBeenCalledWith(ROOM);
      expect(socket.to).toHaveBeenCalledWith(ROOM);
      expect(roomEmit).toHaveBeenCalledWith('voice.peer_joined', {
        userId: USER_ID,
        displayName: 'Juan Dela Cruz',
      });
      expect(socket.emit).toHaveBeenCalledWith('voice.room_state', {
        peerCount: 3,
      });
      expect(socket.disconnect).not.toHaveBeenCalled();
    });

    test('falls back to a peer count of 1 when the room is not tracked yet', () => {
      installServer(new Map());
      const { socket, asSocket } = makeSocket({ data: connectedData });

      gateway.handleConnection(asSocket);

      expect(socket.emit).toHaveBeenCalledWith('voice.room_state', {
        peerCount: 1,
      });
    });
  });

  describe('handleDisconnect', () => {
    test('notifies the room that the peer left', () => {
      const { socket, roomEmit, asSocket } = makeSocket({
        data: { userId: USER_ID, geohash: 'wdw56r' },
      });

      gateway.handleDisconnect(asSocket);

      expect(socket.to).toHaveBeenCalledWith('social:voice:wdw56r');
      expect(roomEmit).toHaveBeenCalledWith('voice.peer_left', {
        userId: USER_ID,
      });
    });

    test('does nothing for sockets that never completed the handshake', () => {
      const { socket, roomEmit, asSocket } = makeSocket({ data: {} });

      gateway.handleDisconnect(asSocket);

      expect(socket.to).not.toHaveBeenCalled();
      expect(roomEmit).not.toHaveBeenCalled();
    });
  });

  describe('handleIncidentCreated', () => {
    const incidentEvent = (
      overrides: Partial<IncidentCreatedEvent> = {},
    ): IncidentCreatedEvent =>
      ({
        incidentId: 'incident-1',
        triggerSource: 'MANUAL_SOS',
        threatType: 'COLLISION',
        threatCategory: 'ASSIST',
        severity: 'MINOR',
        location: { longitude: 121.0, latitude: 14.6 },
        driverId: USER_ID,
        ...overrides,
      }) as unknown as IncidentCreatedEvent;

    test('force-closes every social-voice socket belonging to the victim', () => {
      const victimSocketA = makeSocket({
        data: { userId: USER_ID, geohash: 'wdw56r', displayName: 'Juan' },
      });
      const victimSocketB = makeSocket({
        data: { userId: USER_ID, geohash: 'wdw57a', displayName: 'Juan' },
      });
      const otherUser = makeSocket({
        data: {
          userId: 'other-user',
          geohash: 'wdw56r',
          displayName: 'Pedro',
        },
      });
      installServer(
        new Map(),
        new Map<string, Socket>([
          ['sock-a', victimSocketA.asSocket],
          ['sock-b', victimSocketB.asSocket],
          ['sock-c', otherUser.asSocket],
        ]),
      );

      gateway.handleIncidentCreated(incidentEvent());

      // Both victim sockets receive the terminal frame + disconnect
      expect(victimSocketA.socket.emit).toHaveBeenCalledWith(
        'voice.force_closed',
        { reason: 'incident_started', incidentId: 'incident-1' },
      );
      expect(victimSocketA.socket.disconnect).toHaveBeenCalledWith(true);
      expect(victimSocketB.socket.emit).toHaveBeenCalledWith(
        'voice.force_closed',
        { reason: 'incident_started', incidentId: 'incident-1' },
      );
      expect(victimSocketB.socket.disconnect).toHaveBeenCalledWith(true);

      // Other user is untouched
      expect(otherUser.socket.emit).not.toHaveBeenCalled();
      expect(otherUser.socket.disconnect).not.toHaveBeenCalled();
    });

    test('is a no-op when the incident has no driver (CENTER_MANUAL)', () => {
      const someSocket = makeSocket({
        data: { userId: USER_ID, geohash: 'wdw56r' },
      });
      installServer(new Map(), new Map([['sock-a', someSocket.asSocket]]));

      gateway.handleIncidentCreated(incidentEvent({ driverId: null }));

      expect(someSocket.socket.emit).not.toHaveBeenCalled();
      expect(someSocket.socket.disconnect).not.toHaveBeenCalled();
    });

    test('is a no-op when nobody in social-voice matches the victim', () => {
      const otherSocket = makeSocket({
        data: { userId: 'other-user', geohash: 'wdw56r' },
      });
      installServer(new Map(), new Map([['sock-a', otherSocket.asSocket]]));

      gateway.handleIncidentCreated(incidentEvent());

      expect(otherSocket.socket.emit).not.toHaveBeenCalled();
      expect(otherSocket.socket.disconnect).not.toHaveBeenCalled();
    });

    test('is a no-op when the server has no sockets (e.g. before init)', () => {
      installServer(new Map(), new Map());

      // Must not throw
      expect(() =>
        gateway.handleIncidentCreated(incidentEvent()),
      ).not.toThrow();
    });

    test('emits voice.force_closed BEFORE disconnecting the socket', () => {
      const socket = makeSocket({
        data: { userId: USER_ID, geohash: 'wdw56r' },
      });
      const order: string[] = [];
      socket.socket.emit.mockImplementation(() => {
        order.push('emit');
        return true;
      });
      socket.socket.disconnect.mockImplementation(() => {
        order.push('disconnect');
      });

      installServer(new Map(), new Map([['sock-a', socket.asSocket]]));

      gateway.handleIncidentCreated(incidentEvent());

      expect(order).toEqual(['emit', 'disconnect']);
    });
  });
});
