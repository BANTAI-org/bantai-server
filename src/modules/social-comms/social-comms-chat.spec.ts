import { describe, test, expect, beforeEach, jest } from '@jest/globals';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DatabaseService } from '../../database/database.service';
import { SocialCommsChatController } from './social-comms-chat.controller';
import {
  SocialCommsChatService,
  SocialCommsEvents,
} from './social-comms-chat.service';
import { SocialCommsChatRepository } from './social-comms-chat.repository';
import {
  SocialChannelResponseDto,
  SocialMessageResponseDto,
} from './dto/social-comms.dto';

// Shared mock for the queryRows helper. The name must start with `mock` so it
// can be referenced from the hoisted jest.mock() factory. It's only read
// lazily (when queryRows is called), so there is no TDZ problem.
const mockQueryRows =
  jest.fn<
    (db: unknown, sql: string, params?: unknown[]) => Promise<unknown[]>
  >();

jest.mock('../../common/utils/cursor-pagination-helper.util', () => ({
  queryRows: (db: unknown, sql: string, params?: unknown[]) =>
    mockQueryRows(db, sql, params),
}));

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
const USER_ID = '11111111-1111-4111-8111-111111111111';
const CHANNEL_ID = '22222222-2222-4222-8222-222222222222';

const makeLounge = (
  overrides: Partial<SocialChannelResponseDto> = {},
): SocialChannelResponseDto => ({
  id: CHANNEL_ID,
  name: 'Angkas Lounge',
  operator_name: 'angkas',
  is_joined: false,
  ...overrides,
});

const makeMessage = (
  overrides: Partial<SocialMessageResponseDto> = {},
): SocialMessageResponseDto => ({
  id: 'msg-1',
  channel_id: CHANNEL_ID,
  sender_id: USER_ID,
  sender_name: 'Juan Dela Cruz',
  sender_avatar_url: null,
  content: 'Hello riders',
  type: 'text',
  created_at: '2026-12-05T10:00:00.000Z',
  ...overrides,
});

// Mock factories: plain objects of jest.Mock properties (not class methods) so
// `expect(mock.fn)` doesn't trip @typescript-eslint/unbound-method.
const createRepoMock = () => ({
  getDriverOperator: jest.fn<SocialCommsChatRepository['getDriverOperator']>(),
  findOperatorLounge:
    jest.fn<SocialCommsChatRepository['findOperatorLounge']>(),
  findChannelById: jest.fn<SocialCommsChatRepository['findChannelById']>(),
  isParticipant: jest.fn<SocialCommsChatRepository['isParticipant']>(),
  joinChannel: jest.fn<SocialCommsChatRepository['joinChannel']>(),
  removeParticipant: jest.fn<SocialCommsChatRepository['removeParticipant']>(),
  saveMessage: jest.fn<SocialCommsChatRepository['saveMessage']>(),
  getMessageHistory: jest.fn<SocialCommsChatRepository['getMessageHistory']>(),
});

const createServiceMock = () => ({
  getMyOperatorLounge: jest.fn<SocialCommsChatService['getMyOperatorLounge']>(),
  joinLounge: jest.fn<SocialCommsChatService['joinLounge']>(),
  leaveLounge: jest.fn<SocialCommsChatService['leaveLounge']>(),
  sendMessage: jest.fn<SocialCommsChatService['sendMessage']>(),
  getMessages: jest.fn<SocialCommsChatService['getMessages']>(),
});

// ---------------------------------------------------------------------------
// Controller
// ---------------------------------------------------------------------------
describe('SocialCommsChatController', () => {
  let controller: SocialCommsChatController;
  let mockService: ReturnType<typeof createServiceMock>;

  beforeEach(() => {
    jest.clearAllMocks();
    mockService = createServiceMock();
    controller = new SocialCommsChatController(
      mockService as unknown as SocialCommsChatService,
    );
  });

  describe('getMyLounge', () => {
    test('should delegate to service with the current user id', async () => {
      const lounge = makeLounge({ is_joined: true });
      mockService.getMyOperatorLounge.mockResolvedValue(lounge);

      const result = await controller.getMyLounge(USER_ID);

      expect(mockService.getMyOperatorLounge).toHaveBeenCalledWith(USER_ID);
      expect(result).toEqual(lounge);
    });

    test('should propagate service errors', async () => {
      mockService.getMyOperatorLounge.mockRejectedValue(
        new ForbiddenException('nope'),
      );

      await expect(controller.getMyLounge(USER_ID)).rejects.toThrow(
        ForbiddenException,
      );
    });
  });

  describe('join', () => {
    test('should call joinLounge and return { success: true }', async () => {
      mockService.joinLounge.mockResolvedValue(undefined);

      const result = await controller.join(CHANNEL_ID, USER_ID);

      expect(mockService.joinLounge).toHaveBeenCalledWith(CHANNEL_ID, USER_ID);
      expect(result).toEqual({ success: true });
    });

    test('should not return success when service throws', async () => {
      mockService.joinLounge.mockRejectedValue(
        new NotFoundException('Lounge not found.'),
      );

      await expect(controller.join(CHANNEL_ID, USER_ID)).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('leave', () => {
    test('should call leaveLounge and return void', async () => {
      mockService.leaveLounge.mockResolvedValue(undefined);

      const result = await controller.leave(CHANNEL_ID, USER_ID);

      expect(mockService.leaveLounge).toHaveBeenCalledWith(CHANNEL_ID, USER_ID);
      expect(result).toBeUndefined();
    });

    test('should propagate service errors', async () => {
      mockService.leaveLounge.mockRejectedValue(
        new NotFoundException('Lounge not found.'),
      );

      await expect(controller.leave(CHANNEL_ID, USER_ID)).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('sendMessage', () => {
    test('should pass channel, user and dto content to service', async () => {
      const message = makeMessage();
      mockService.sendMessage.mockResolvedValue(message);

      const result = await controller.sendMessage(
        CHANNEL_ID,
        { content: 'Hello riders' },
        USER_ID,
      );

      expect(mockService.sendMessage).toHaveBeenCalledWith(
        CHANNEL_ID,
        USER_ID,
        'Hello riders',
      );
      expect(result).toEqual(message);
    });
  });

  describe('getMessages', () => {
    test('should default limit to 50 when not provided', async () => {
      mockService.getMessages.mockResolvedValue([]);

      await controller.getMessages(CHANNEL_ID, USER_ID);

      expect(mockService.getMessages).toHaveBeenCalledWith(
        CHANNEL_ID,
        USER_ID,
        50,
      );
    });

    test('should parse the limit query string to a number', async () => {
      mockService.getMessages.mockResolvedValue([makeMessage()]);

      const result = await controller.getMessages(CHANNEL_ID, USER_ID, '20');

      expect(mockService.getMessages).toHaveBeenCalledWith(
        CHANNEL_ID,
        USER_ID,
        20,
      );
      expect(result).toHaveLength(1);
    });
  });
});

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------
describe('SocialCommsChatService', () => {
  let service: SocialCommsChatService;
  let mockRepo: ReturnType<typeof createRepoMock>;
  let mockEvents: {
    emit: jest.Mock<(event: string, payload: unknown) => boolean>;
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockRepo = createRepoMock();
    mockEvents = {
      emit: jest.fn<(event: string, payload: unknown) => boolean>(),
    };
    service = new SocialCommsChatService(
      mockRepo as unknown as SocialCommsChatRepository,
      mockEvents as unknown as EventEmitter2,
    );
  });

  describe('getMyOperatorLounge', () => {
    test('should throw NotFoundException when driver has no profile', async () => {
      mockRepo.getDriverOperator.mockResolvedValue(null);

      await expect(service.getMyOperatorLounge(USER_ID)).rejects.toThrow(
        NotFoundException,
      );
      expect(mockRepo.findOperatorLounge).not.toHaveBeenCalled();
    });

    test('should throw ForbiddenException for independent riders', async () => {
      mockRepo.getDriverOperator.mockResolvedValue('independent');

      await expect(service.getMyOperatorLounge(USER_ID)).rejects.toThrow(
        ForbiddenException,
      );
      expect(mockRepo.findOperatorLounge).not.toHaveBeenCalled();
    });

    test('should throw NotFoundException when the operator has no lounge', async () => {
      mockRepo.getDriverOperator.mockResolvedValue('angkas');
      mockRepo.findOperatorLounge.mockResolvedValue(null);

      await expect(service.getMyOperatorLounge(USER_ID)).rejects.toThrow(
        'No lounge found for operator: angkas',
      );
    });

    test('should return the lounge with is_joined = true for participants', async () => {
      mockRepo.getDriverOperator.mockResolvedValue('angkas');
      mockRepo.findOperatorLounge.mockResolvedValue(makeLounge());
      mockRepo.isParticipant.mockResolvedValue(true);

      const result = await service.getMyOperatorLounge(USER_ID);

      expect(mockRepo.findOperatorLounge).toHaveBeenCalledWith('angkas');
      expect(mockRepo.isParticipant).toHaveBeenCalledWith(CHANNEL_ID, USER_ID);
      expect(result).toEqual(makeLounge({ is_joined: true }));
    });

    test('should return the lounge with is_joined = false for non-participants', async () => {
      mockRepo.getDriverOperator.mockResolvedValue('angkas');
      mockRepo.findOperatorLounge.mockResolvedValue(makeLounge());
      mockRepo.isParticipant.mockResolvedValue(false);

      const result = await service.getMyOperatorLounge(USER_ID);

      expect(result.is_joined).toBe(false);
    });
  });

  describe('joinLounge', () => {
    test('should throw NotFoundException when the channel does not exist', async () => {
      mockRepo.findChannelById.mockResolvedValue(null);

      await expect(service.joinLounge(CHANNEL_ID, USER_ID)).rejects.toThrow(
        NotFoundException,
      );
      expect(mockRepo.getDriverOperator).not.toHaveBeenCalled();
      expect(mockRepo.joinChannel).not.toHaveBeenCalled();
    });

    test("should throw ForbiddenException when joining another operator's lounge", async () => {
      mockRepo.findChannelById.mockResolvedValue(makeLounge());
      mockRepo.getDriverOperator.mockResolvedValue('joyride');

      await expect(service.joinLounge(CHANNEL_ID, USER_ID)).rejects.toThrow(
        'You cannot join the angkas lounge.',
      );
      expect(mockRepo.joinChannel).not.toHaveBeenCalled();
    });

    test('should throw ForbiddenException when the driver has no operator', async () => {
      mockRepo.findChannelById.mockResolvedValue(makeLounge());
      mockRepo.getDriverOperator.mockResolvedValue(null);

      await expect(service.joinLounge(CHANNEL_ID, USER_ID)).rejects.toThrow(
        ForbiddenException,
      );
      expect(mockRepo.joinChannel).not.toHaveBeenCalled();
    });

    test('should join the channel when operators match', async () => {
      mockRepo.findChannelById.mockResolvedValue(makeLounge());
      mockRepo.getDriverOperator.mockResolvedValue('angkas');
      mockRepo.joinChannel.mockResolvedValue(undefined);

      await expect(
        service.joinLounge(CHANNEL_ID, USER_ID),
      ).resolves.toBeUndefined();

      expect(mockRepo.joinChannel).toHaveBeenCalledWith(CHANNEL_ID, USER_ID);
    });
  });

  describe('leaveLounge', () => {
    test('should throw NotFoundException when the channel does not exist', async () => {
      mockRepo.findChannelById.mockResolvedValue(null);

      await expect(service.leaveLounge(CHANNEL_ID, USER_ID)).rejects.toThrow(
        'Lounge not found.',
      );
      expect(mockRepo.isParticipant).not.toHaveBeenCalled();
      expect(mockRepo.removeParticipant).not.toHaveBeenCalled();
    });

    test('should be a no-op when the user is not a member', async () => {
      mockRepo.findChannelById.mockResolvedValue(makeLounge());
      mockRepo.isParticipant.mockResolvedValue(false);

      await expect(
        service.leaveLounge(CHANNEL_ID, USER_ID),
      ).resolves.toBeUndefined();

      expect(mockRepo.isParticipant).toHaveBeenCalledWith(CHANNEL_ID, USER_ID);
      expect(mockRepo.removeParticipant).not.toHaveBeenCalled();
    });

    test('should remove the participant when they are a member', async () => {
      mockRepo.findChannelById.mockResolvedValue(makeLounge());
      mockRepo.isParticipant.mockResolvedValue(true);
      mockRepo.removeParticipant.mockResolvedValue(undefined);

      await expect(
        service.leaveLounge(CHANNEL_ID, USER_ID),
      ).resolves.toBeUndefined();

      expect(mockRepo.removeParticipant).toHaveBeenCalledWith(
        CHANNEL_ID,
        USER_ID,
      );
    });

    test('is idempotent — a second call after the first is a no-op', async () => {
      mockRepo.findChannelById.mockResolvedValue(makeLounge());
      // First call: member → removed
      mockRepo.isParticipant.mockResolvedValueOnce(true);
      mockRepo.removeParticipant.mockResolvedValueOnce(undefined);
      // Second call: no longer a member → no-op
      mockRepo.isParticipant.mockResolvedValueOnce(false);

      await service.leaveLounge(CHANNEL_ID, USER_ID);
      await service.leaveLounge(CHANNEL_ID, USER_ID);

      expect(mockRepo.removeParticipant).toHaveBeenCalledTimes(1);
    });
  });

  describe('sendMessage', () => {
    test('should throw ForbiddenException and not save/emit for non-members', async () => {
      mockRepo.isParticipant.mockResolvedValue(false);

      await expect(
        service.sendMessage(CHANNEL_ID, USER_ID, 'hi'),
      ).rejects.toThrow('You must join the lounge before sending messages.');

      expect(mockRepo.saveMessage).not.toHaveBeenCalled();
      expect(mockEvents.emit).not.toHaveBeenCalled();
    });

    test('should save the message, emit MESSAGE_NEW and return the message', async () => {
      const message = makeMessage({ content: 'hi' });
      mockRepo.isParticipant.mockResolvedValue(true);
      mockRepo.saveMessage.mockResolvedValue(message);

      const result = await service.sendMessage(CHANNEL_ID, USER_ID, 'hi');

      expect(mockRepo.saveMessage).toHaveBeenCalledWith(
        CHANNEL_ID,
        USER_ID,
        'hi',
      );
      expect(mockEvents.emit).toHaveBeenCalledWith(
        SocialCommsEvents.MESSAGE_NEW,
        { channelId: CHANNEL_ID, message },
      );
      expect(result).toBe(message);
    });
  });

  describe('getMessages', () => {
    test('should throw ForbiddenException for non-members', async () => {
      mockRepo.isParticipant.mockResolvedValue(false);

      await expect(service.getMessages(CHANNEL_ID, USER_ID)).rejects.toThrow(
        'You must join the lounge to view messages.',
      );
      expect(mockRepo.getMessageHistory).not.toHaveBeenCalled();
    });

    test('should return history using the default limit of 50', async () => {
      const history = [makeMessage()];
      mockRepo.isParticipant.mockResolvedValue(true);
      mockRepo.getMessageHistory.mockResolvedValue(history);

      const result = await service.getMessages(CHANNEL_ID, USER_ID);

      expect(mockRepo.getMessageHistory).toHaveBeenCalledWith(CHANNEL_ID, 50);
      expect(result).toBe(history);
    });

    test('should forward a custom limit to the repository', async () => {
      mockRepo.isParticipant.mockResolvedValue(true);
      mockRepo.getMessageHistory.mockResolvedValue([]);

      await service.getMessages(CHANNEL_ID, USER_ID, 10);

      expect(mockRepo.getMessageHistory).toHaveBeenCalledWith(CHANNEL_ID, 10);
    });
  });
});

// ---------------------------------------------------------------------------
// Repository
// ---------------------------------------------------------------------------
describe('SocialCommsChatRepository', () => {
  let repo: SocialCommsChatRepository;
  let mockDb: {
    query: jest.Mock<(sql: string, params?: unknown[]) => Promise<unknown>>;
  };

  const messageRow = {
    id: 'msg-1',
    channel_id: CHANNEL_ID,
    sender_id: USER_ID,
    f_name: 'Juan',
    l_name: 'Dela Cruz',
    avatar_url: 'https://cdn.example.com/avatar.jpg',
    content: 'Hello riders',
    type: 'text',
    created_at: new Date('2026-12-05T10:00:00.000Z'),
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockDb = {
      query: jest.fn<(sql: string, params?: unknown[]) => Promise<unknown>>(),
    };
    repo = new SocialCommsChatRepository(mockDb as unknown as DatabaseService);
  });

  describe('getDriverOperator', () => {
    test('should return the service provider', async () => {
      mockQueryRows.mockResolvedValue([{ service_provider: 'angkas' }]);

      const result = await repo.getDriverOperator(USER_ID);

      expect(result).toBe('angkas');
      expect(mockQueryRows).toHaveBeenCalledWith(
        mockDb,
        expect.stringContaining('FROM d_profile'),
        [USER_ID],
      );
    });

    test('should return null when no profile exists', async () => {
      mockQueryRows.mockResolvedValue([]);

      await expect(repo.getDriverOperator(USER_ID)).resolves.toBeNull();
    });
  });

  describe('findOperatorLounge', () => {
    test('should return the lounge row', async () => {
      const lounge = makeLounge();
      mockQueryRows.mockResolvedValue([lounge]);

      const result = await repo.findOperatorLounge('angkas');

      expect(result).toEqual(lounge);
      expect(mockQueryRows).toHaveBeenCalledWith(
        mockDb,
        expect.stringContaining('social_channel'),
        ['angkas'],
      );
    });

    test('should return null when no lounge exists', async () => {
      mockQueryRows.mockResolvedValue([]);

      await expect(repo.findOperatorLounge('angkas')).resolves.toBeNull();
    });
  });

  describe('findChannelById', () => {
    test('should return the channel row', async () => {
      const lounge = makeLounge();
      mockQueryRows.mockResolvedValue([lounge]);

      const result = await repo.findChannelById(CHANNEL_ID);

      expect(result).toEqual(lounge);
      expect(mockQueryRows).toHaveBeenCalledWith(
        mockDb,
        expect.stringContaining('WHERE id = $1::uuid'),
        [CHANNEL_ID],
      );
    });

    test('should return null when the channel does not exist', async () => {
      mockQueryRows.mockResolvedValue([]);

      await expect(repo.findChannelById(CHANNEL_ID)).resolves.toBeNull();
    });
  });

  describe('isParticipant', () => {
    test('should return true when the user is an active participant', async () => {
      mockQueryRows.mockResolvedValue([{ exists: true }]);

      const result = await repo.isParticipant(CHANNEL_ID, USER_ID);

      expect(result).toBe(true);
      expect(mockQueryRows).toHaveBeenCalledWith(
        mockDb,
        expect.stringContaining('left_at IS NULL'),
        [CHANNEL_ID, USER_ID],
      );
    });

    test('should return false when the user is not a participant', async () => {
      mockQueryRows.mockResolvedValue([{ exists: false }]);

      await expect(repo.isParticipant(CHANNEL_ID, USER_ID)).resolves.toBe(
        false,
      );
    });

    test('should return false when no row is returned', async () => {
      mockQueryRows.mockResolvedValue([]);

      await expect(repo.isParticipant(CHANNEL_ID, USER_ID)).resolves.toBe(
        false,
      );
    });
  });

  describe('joinChannel', () => {
    test('should upsert the participant row', async () => {
      mockDb.query.mockResolvedValue({ rowCount: 1 });

      await repo.joinChannel(CHANNEL_ID, USER_ID);

      expect(mockDb.query).toHaveBeenCalledTimes(1);
      expect(mockDb.query).toHaveBeenCalledWith(
        expect.stringContaining('ON CONFLICT (channel_id, user_id)'),
        [CHANNEL_ID, USER_ID],
      );
    });
  });

  describe('removeParticipant', () => {
    test('should soft-delete the participant row', async () => {
      mockDb.query.mockResolvedValue({ rowCount: 1 });

      await repo.removeParticipant(CHANNEL_ID, USER_ID);

      expect(mockDb.query).toHaveBeenCalledTimes(1);
      expect(mockDb.query).toHaveBeenCalledWith(
        expect.stringContaining(
          'UPDATE social_participant SET left_at = now()',
        ),
        [CHANNEL_ID, USER_ID],
      );
    });

    test('should scope the UPDATE to left_at IS NULL', async () => {
      mockDb.query.mockResolvedValue({ rowCount: 1 });

      await repo.removeParticipant(CHANNEL_ID, USER_ID);

      expect(mockDb.query).toHaveBeenCalledWith(
        expect.stringContaining('left_at IS NULL'),
        [CHANNEL_ID, USER_ID],
      );
    });

    test('should be safe when the row is already soft-deleted (rowCount = 0)', async () => {
      mockDb.query.mockResolvedValue({ rowCount: 0 });

      await expect(
        repo.removeParticipant(CHANNEL_ID, USER_ID),
      ).resolves.toBeUndefined();
    });
  });

  describe('saveMessage', () => {
    test('should insert and map the returned row to a response DTO', async () => {
      mockQueryRows.mockResolvedValue([messageRow]);

      const result = await repo.saveMessage(
        CHANNEL_ID,
        USER_ID,
        'Hello riders',
      );

      expect(mockQueryRows).toHaveBeenCalledWith(
        mockDb,
        expect.stringContaining('INSERT INTO social_message'),
        [CHANNEL_ID, USER_ID, 'Hello riders'],
      );
      expect(result).toEqual({
        id: 'msg-1',
        channel_id: CHANNEL_ID,
        sender_id: USER_ID,
        sender_name: 'Juan Dela Cruz',
        sender_avatar_url: 'https://cdn.example.com/avatar.jpg',
        content: 'Hello riders',
        type: 'text',
        created_at: '2026-12-05T10:00:00.000Z',
      });
    });

    test('should keep a null avatar url', async () => {
      mockQueryRows.mockResolvedValue([{ ...messageRow, avatar_url: null }]);

      const result = await repo.saveMessage(
        CHANNEL_ID,
        USER_ID,
        'Hello riders',
      );

      expect(result.sender_avatar_url).toBeNull();
    });
  });

  describe('getMessageHistory', () => {
    test('should map rows and default the limit to 50', async () => {
      mockQueryRows.mockResolvedValue([
        messageRow,
        { ...messageRow, id: 'msg-2', f_name: 'Maria', l_name: 'Santos' },
      ]);

      const result = await repo.getMessageHistory(CHANNEL_ID);

      expect(mockQueryRows).toHaveBeenCalledWith(
        mockDb,
        expect.stringContaining('ORDER BY m.created_at DESC LIMIT $2'),
        [CHANNEL_ID, 50],
      );
      expect(result).toHaveLength(2);
      expect(result[0].sender_name).toBe('Juan Dela Cruz');
      expect(result[1].sender_name).toBe('Maria Santos');
      expect(result[1].created_at).toBe('2026-12-05T10:00:00.000Z');
    });

    test('should pass a custom limit', async () => {
      mockQueryRows.mockResolvedValue([]);

      const result = await repo.getMessageHistory(CHANNEL_ID, 5);

      expect(mockQueryRows).toHaveBeenCalledWith(mockDb, expect.any(String), [
        CHANNEL_ID,
        5,
      ]);
      expect(result).toEqual([]);
    });
  });
});
