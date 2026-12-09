import {
  describe,
  test,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
  jest,
} from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitter2, EventEmitterModule } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { DatabaseService } from '../../../src/database/database.service';
import { queryRows } from '../../../src/common/utils/cursor-pagination-helper.util';
import { SocialCommsModule } from '../../../src/modules/social-comms/social-comms.module';
import {
  SocialCommsChatService,
  SocialCommsEvents,
} from '../../../src/modules/social-comms/social-comms-chat.service';

interface SeededUser {
  id: string;
  fName: string;
  lName: string;
  avatarUrl: string | null;
}

describe('SocialCommsChatService (integration)', () => {
  let moduleRef: TestingModule;
  let service: SocialCommsChatService;
  let db: DatabaseService;
  let events: EventEmitter2;

  const createdUserIds: string[] = [];
  const createdChannelIds: string[] = [];

  // ---------------------------------------------------------------------
  // Seeding helpers
  // ---------------------------------------------------------------------
  async function seedUser(
    opts: {
      fName?: string;
      lName?: string;
      avatarUrl?: string | null;
      /** null = no d_profile row at all */
      operator?: string | null;
    } = {},
  ): Promise<SeededUser> {
    const user: SeededUser = {
      id: randomUUID(),
      fName: opts.fName ?? 'Juan',
      lName: opts.lName ?? 'Dela Cruz',
      avatarUrl: opts.avatarUrl ?? null,
    };

    await db.query(
      `INSERT INTO user_account (id, f_name, l_name, email, role, avatar_url)
       VALUES ($1::uuid, $2, $3, $4, 'driver', $5)`,
      [
        user.id,
        user.fName,
        user.lName,
        `${user.id}@example.com`,
        user.avatarUrl,
      ],
    );
    createdUserIds.push(user.id);

    if (opts.operator !== null) {
      const operator = opts.operator ?? 'angkas';
      // Ensure 'independent' gets NULL, others get a mock service_id
      const serviceId = operator === 'independent' ? null : 'MOCK-SVC-123';

      await db.query(
        `INSERT INTO d_profile (
          user_id, service_provider, service_id, plate_number, blood_type, address, date_of_birth,
          emergency_contacts, license_number, license_expires_at, years_riding,
          vehicle_model, vehicle_color, medical_conditions, data_sharing_consented_at
        ) VALUES (
          $1::uuid, $2, $3, 'ABC-1234', 'O+', '123 Test St', '1990-01-01',
          '[]'::jsonb, 'N01-23-456789', '2030-01-01', 5,
          'Honda Click', 'Black', 'None', now()
        )`,
        [user.id, operator, serviceId],
      );
    }
    return user;
  }

  async function getLoungeId(operator: string): Promise<string> {
    const [row] = await queryRows<{ id: string }>(
      db,
      `SELECT id FROM social_channel
        WHERE type = 'operator' AND operator_name = $1`,
      [operator],
    );
    if (!row)
      throw new Error(
        `Lounge for ${operator} not found. Did you run the seed migration?`,
      );
    return row.id;
  }

  /** An isolated channel so history assertions aren't affected by other tests. */
  async function createPrivateChannel(): Promise<string> {
    const id = randomUUID();
    await db.query(
      `INSERT INTO social_channel (id, name, type)
       VALUES ($1::uuid, $2, 'global')`,
      [id, `test-channel-${id}`],
    );
    createdChannelIds.push(id);
    return id;
  }

  async function addParticipant(
    channelId: string,
    userId: string,
  ): Promise<void> {
    await db.query(
      `INSERT INTO social_participant (channel_id, user_id)
       VALUES ($1::uuid, $2::uuid)`,
      [channelId, userId],
    );
  }

  async function markLeft(channelId: string, userId: string): Promise<void> {
    await db.query(
      `UPDATE social_participant SET left_at = now()
        WHERE channel_id = $1::uuid AND user_id = $2::uuid`,
      [channelId, userId],
    );
  }

  async function getParticipantRows(channelId: string, userId: string) {
    return queryRows<{ left_at: Date | null }>(
      db,
      `SELECT left_at FROM social_participant
        WHERE channel_id = $1::uuid AND user_id = $2::uuid`,
      [channelId, userId],
    );
  }

  async function countMessagesBy(
    channelId: string,
    senderId: string,
  ): Promise<number> {
    const [row] = await queryRows<{ count: string }>(
      db,
      `SELECT count(*)::text AS count FROM social_message
        WHERE channel_id = $1::uuid AND sender_id = $2::uuid`,
      [channelId, senderId],
    );
    return Number(row.count);
  }

  // ---------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------
  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true }),
        EventEmitterModule.forRoot(),
        SocialCommsModule,
      ],
    }).compile();
    await moduleRef.init();

    service = moduleRef.get(SocialCommsChatService);
    db = moduleRef.get(DatabaseService, { strict: false });
    events = moduleRef.get(EventEmitter2);
  }, 30_000);

  afterAll(async () => {
    if (createdUserIds.length > 0) {
      await db.query(`DELETE FROM user_account WHERE id = ANY($1::uuid[])`, [
        createdUserIds,
      ]);
    }
    if (createdChannelIds.length > 0) {
      await db.query(`DELETE FROM social_channel WHERE id = ANY($1::uuid[])`, [
        createdChannelIds,
      ]);
    }
    await moduleRef.close();
  }, 30_000);

  // ---------------------------------------------------------------------
  // getMyOperatorLounge
  // ---------------------------------------------------------------------
  describe('getMyOperatorLounge', () => {
    test("returns the driver's operator lounge with is_joined = false before joining", async () => {
      const driver = await seedUser({ operator: 'angkas' });

      const lounge = await service.getMyOperatorLounge(driver.id);

      expect(lounge).toEqual({
        id: await getLoungeId('angkas'),
        name: 'Angkas Lounge',
        operator_name: 'angkas',
        is_joined: false,
      });
    });

    test('reports is_joined = true after joining', async () => {
      const driver = await seedUser({ operator: 'joyride' });
      const lounge = await service.getMyOperatorLounge(driver.id);

      await service.joinLounge(lounge.id, driver.id);

      const after = await service.getMyOperatorLounge(driver.id);
      expect(after.operator_name).toBe('joyride');
      expect(after.is_joined).toBe(true);
    });

    test('reports is_joined = false again once the driver has left', async () => {
      const driver = await seedUser({ operator: 'move_it' });
      const lounge = await service.getMyOperatorLounge(driver.id);
      await service.joinLounge(lounge.id, driver.id);

      await markLeft(lounge.id, driver.id);

      const after = await service.getMyOperatorLounge(driver.id);
      expect(after.is_joined).toBe(false);
    });

    test('throws ForbiddenException for independent riders', async () => {
      const driver = await seedUser({ operator: 'independent' });

      await expect(service.getMyOperatorLounge(driver.id)).rejects.toThrow(
        ForbiddenException,
      );
    });

    test('throws NotFoundException when the user has no driver profile', async () => {
      const user = await seedUser({ operator: null });

      await expect(service.getMyOperatorLounge(user.id)).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  // ---------------------------------------------------------------------
  // joinLounge
  // ---------------------------------------------------------------------
  describe('joinLounge', () => {
    test('creates an active participant row', async () => {
      const driver = await seedUser({ operator: 'angkas' });
      const loungeId = await getLoungeId('angkas');

      await service.joinLounge(loungeId, driver.id);

      const rows = await getParticipantRows(loungeId, driver.id);
      expect(rows).toHaveLength(1);
      expect(rows[0].left_at).toBeNull();
    });

    test('is idempotent: joining twice keeps a single participant row', async () => {
      const driver = await seedUser({ operator: 'angkas' });
      const loungeId = await getLoungeId('angkas');

      await service.joinLounge(loungeId, driver.id);
      await service.joinLounge(loungeId, driver.id);

      const rows = await getParticipantRows(loungeId, driver.id);
      expect(rows).toHaveLength(1);
    });

    test('re-joining after leaving clears left_at', async () => {
      const driver = await seedUser({ operator: 'angkas' });
      const loungeId = await getLoungeId('angkas');
      await service.joinLounge(loungeId, driver.id);
      await markLeft(loungeId, driver.id);
      expect(
        (await getParticipantRows(loungeId, driver.id))[0].left_at,
      ).not.toBeNull();

      await service.joinLounge(loungeId, driver.id);

      const rows = await getParticipantRows(loungeId, driver.id);
      expect(rows).toHaveLength(1);
      expect(rows[0].left_at).toBeNull();
    });

    test("rejects joining another operator's lounge and writes nothing", async () => {
      const driver = await seedUser({ operator: 'angkas' });
      const joyrideId = await getLoungeId('joyride');

      await expect(service.joinLounge(joyrideId, driver.id)).rejects.toThrow(
        'You cannot join the joyride lounge.',
      );

      expect(await getParticipantRows(joyrideId, driver.id)).toHaveLength(0);
    });

    test('rejects independent riders and writes nothing', async () => {
      const driver = await seedUser({ operator: 'independent' });
      const loungeId = await getLoungeId('angkas');

      await expect(service.joinLounge(loungeId, driver.id)).rejects.toThrow(
        ForbiddenException,
      );

      expect(await getParticipantRows(loungeId, driver.id)).toHaveLength(0);
    });

    test('throws NotFoundException for an unknown channel', async () => {
      const driver = await seedUser({ operator: 'angkas' });

      await expect(service.joinLounge(randomUUID(), driver.id)).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  // ---------------------------------------------------------------------
  // sendMessage
  // ---------------------------------------------------------------------
  describe('sendMessage', () => {
    const handler = jest.fn();

    beforeEach(() => {
      handler.mockClear();
      events.on(SocialCommsEvents.MESSAGE_NEW, handler);
    });

    afterEach(() => {
      events.off(SocialCommsEvents.MESSAGE_NEW, handler);
    });

    test('rejects non-members, persists nothing and emits nothing', async () => {
      const driver = await seedUser({ operator: 'angkas' });
      const loungeId = await getLoungeId('angkas');

      await expect(
        service.sendMessage(loungeId, driver.id, 'hello?'),
      ).rejects.toThrow('You must join the lounge before sending messages.');

      expect(await countMessagesBy(loungeId, driver.id)).toBe(0);
      expect(handler).not.toHaveBeenCalled();
    });

    test('rejects members who have left the lounge', async () => {
      const driver = await seedUser({ operator: 'angkas' });
      const loungeId = await getLoungeId('angkas');
      await service.joinLounge(loungeId, driver.id);
      await markLeft(loungeId, driver.id);

      await expect(
        service.sendMessage(loungeId, driver.id, 'still here'),
      ).rejects.toThrow(ForbiddenException);

      expect(await countMessagesBy(loungeId, driver.id)).toBe(0);
    });

    test('persists the message, returns the joined DTO and emits MESSAGE_NEW', async () => {
      const driver = await seedUser({
        operator: 'angkas',
        fName: 'Maria',
        lName: 'Santos',
        avatarUrl: 'https://cdn.example.com/maria.jpg',
      });
      const loungeId = await getLoungeId('angkas');
      await service.joinLounge(loungeId, driver.id);

      const message = await service.sendMessage(
        loungeId,
        driver.id,
        'Heavy traffic on EDSA',
      );

      expect(message).toEqual({
        id: expect.any(String),
        channel_id: loungeId,
        sender_id: driver.id,
        sender_name: 'Maria Santos',
        sender_avatar_url: 'https://cdn.example.com/maria.jpg',
        content: 'Heavy traffic on EDSA',
        type: 'text',
        created_at: expect.any(String),
      });
      expect(new Date(message.created_at).toISOString()).toBe(
        message.created_at,
      );

      const stored = await queryRows<{ content: string; type: string }>(
        db,
        `SELECT content, type FROM social_message WHERE id = $1::uuid`,
        [message.id],
      );
      expect(stored).toEqual([
        { content: 'Heavy traffic on EDSA', type: 'text' },
      ]);

      expect(handler).toHaveBeenCalledTimes(1);
      expect(handler).toHaveBeenCalledWith({ channelId: loungeId, message });
    });
  });

  // ---------------------------------------------------------------------
  // getMessages
  // ---------------------------------------------------------------------
  describe('getMessages', () => {
    test('rejects non-members', async () => {
      const driver = await seedUser({ operator: 'angkas' });
      const loungeId = await getLoungeId('angkas');

      await expect(service.getMessages(loungeId, driver.id)).rejects.toThrow(
        'You must join the lounge to view messages.',
      );
    });

    test('returns newest messages first and respects the limit', async () => {
      const channelId = await createPrivateChannel();
      const driver = await seedUser();
      await addParticipant(channelId, driver.id);

      await service.sendMessage(channelId, driver.id, 'one');
      await service.sendMessage(channelId, driver.id, 'two');
      await service.sendMessage(channelId, driver.id, 'three');

      const all = await service.getMessages(channelId, driver.id);
      expect(all.map((m) => m.content)).toEqual(['three', 'two', 'one']);

      const limited = await service.getMessages(channelId, driver.id, 2);
      expect(limited.map((m) => m.content)).toEqual(['three', 'two']);
    });

    test('only returns messages from the requested channel', async () => {
      const channelA = await createPrivateChannel();
      const channelB = await createPrivateChannel();
      const driver = await seedUser();
      await addParticipant(channelA, driver.id);
      await addParticipant(channelB, driver.id);

      await service.sendMessage(channelA, driver.id, 'in A');
      await service.sendMessage(channelB, driver.id, 'in B');

      const history = await service.getMessages(channelA, driver.id);
      expect(history.map((m) => m.content)).toEqual(['in A']);
      expect(history.every((m) => m.channel_id === channelA)).toBe(true);
    });

    test("lets another member read a teammate's messages with sender details", async () => {
      const channelId = await createPrivateChannel();
      const sender = await seedUser({
        fName: 'Maria',
        lName: 'Santos',
        avatarUrl: 'https://cdn.example.com/maria.jpg',
      });
      const reader = await seedUser({ fName: 'Pedro', lName: 'Reyes' });
      await addParticipant(channelId, sender.id);
      await addParticipant(channelId, reader.id);

      await service.sendMessage(channelId, sender.id, 'Anyone near Cubao?');

      const history = await service.getMessages(channelId, reader.id);
      expect(history).toHaveLength(1);
      expect(history[0]).toMatchObject({
        sender_id: sender.id,
        sender_name: 'Maria Santos',
        sender_avatar_url: 'https://cdn.example.com/maria.jpg',
        content: 'Anyone near Cubao?',
      });
    });
  });

  // ---------------------------------------------------------------------
  // End-to-end flow through the seeded operator lounge
  // ---------------------------------------------------------------------
  describe('full flow', () => {
    test('find lounge → join → send → read back', async () => {
      const driver = await seedUser({
        operator: 'move_it',
        fName: 'Ana',
        lName: 'Lopez',
      });

      const lounge = await service.getMyOperatorLounge(driver.id);
      expect(lounge.is_joined).toBe(false);

      await service.joinLounge(lounge.id, driver.id);
      expect((await service.getMyOperatorLounge(driver.id)).is_joined).toBe(
        true,
      );

      const sent = await service.sendMessage(lounge.id, driver.id, 'Kumusta!');

      const history = await service.getMessages(lounge.id, driver.id);
      expect(history.find((m) => m.id === sent.id)).toEqual(sent);
    });
  });
});
