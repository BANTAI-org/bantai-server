/**
 * Communications Module Test Suite
 *
 * Covers:
 * - CommsService: channel management, participant handling, PTT queue, messaging
 * - CommsGateway: WebSocket authentication, event emission
 * - Authorization: role-based access, command center boundaries
 */

import { describe, test, expect, beforeEach, jest } from '@jest/globals';
import { Role } from '../../common/enums/role-enum';
import { CommParticipantRole } from './enums/comms-participant-role.enum';
import { CommsEvents, CommsGateway } from './comms.gateway';
import { CommsService } from './comms.service';

/* =====================================================================
 * TYPES
 * ===================================================================== */

type ServiceDeps = ConstructorParameters<typeof CommsService>;
type GatewayDeps = ConstructorParameters<typeof CommsGateway>;
type GatewaySocket = Parameters<CommsGateway['handleConnection']>[0];
type QueueUpdatedPayload = Parameters<CommsGateway['handleQueueUpdated']>[0];
type NewMessagePayload = Parameters<CommsGateway['handleNewMessage']>[0];
type IncidentCreatedPayload = Parameters<
  CommsService['handleIncidentCreated']
>[0];

type AsyncFn = (...args: any[]) => Promise<any>;
type SyncFn = (...args: any[]) => void;
type ChainFn = (...args: any[]) => any;

type AsyncMock = jest.Mock<AsyncFn>;
type NextFn = (err?: Error) => void;

interface TestSocketData {
  user?: { id: string; role: Role };
  channelId?: string;
}

interface MockSocket {
  data: TestSocketData;
  handshake: {
    query: Record<string, string>;
    auth: Record<string, string>;
    headers: Record<string, string>;
  };
  join: jest.Mock<SyncFn>;
  disconnect: jest.Mock<SyncFn>;
}

interface MockServer {
  use: jest.Mock<SyncFn>;
  to: jest.Mock<ChainFn>;
  emit: jest.Mock<SyncFn>;
}

interface GatewayInternals {
  server: MockServer;
  handleHandshake: (socket: MockSocket, next: NextFn) => Promise<void>;
}

interface MockRepo {
  findChannelByIncident: AsyncMock;
  getChannelById: AsyncMock;
  createIncidentChannel: AsyncMock;
  updateCfMeetingId: AsyncMock;
  findActiveChannelByUser: AsyncMock;
  getIncidentCommsContext: AsyncMock;
  canUserCommunicate: AsyncMock;
  isParticipant: AsyncMock;
  addParticipant: AsyncMock;
  removeParticipant: AsyncMock;
  getParticipants: AsyncMock;
  requestMicAtomic: AsyncMock;
  releaseMicAtomic: AsyncMock;
  getRadioQueue: AsyncMock;
  saveMessage: AsyncMock;
  getMessageHistory: AsyncMock;
  isAdminAuthorizedForIncident: AsyncMock;
}

/* =====================================================================
 * MOCK FACTORIES
 * ===================================================================== */

const createMockRepo = (): MockRepo => ({
  findChannelByIncident: jest.fn<AsyncFn>(),
  getChannelById: jest.fn<AsyncFn>(),
  createIncidentChannel: jest.fn<AsyncFn>(),
  updateCfMeetingId: jest.fn<AsyncFn>(),
  findActiveChannelByUser: jest.fn<AsyncFn>(),
  getIncidentCommsContext: jest.fn<AsyncFn>(),
  canUserCommunicate: jest.fn<AsyncFn>(),
  isParticipant: jest.fn<AsyncFn>(),
  addParticipant: jest.fn<AsyncFn>(),
  removeParticipant: jest.fn<AsyncFn>(),
  getParticipants: jest.fn<AsyncFn>(),
  requestMicAtomic: jest.fn<AsyncFn>(),
  releaseMicAtomic: jest.fn<AsyncFn>(),
  getRadioQueue: jest.fn<AsyncFn>(),
  saveMessage: jest.fn<AsyncFn>(),
  getMessageHistory: jest.fn<AsyncFn>(),
  isAdminAuthorizedForIncident: jest.fn<AsyncFn>(),
});

const createMockRealtimeKit = () => ({
  createMeeting: jest.fn<AsyncFn>(),
  generateParticipantToken: jest.fn<AsyncFn>(),
});

const createMockEvents = () => ({
  emit: jest.fn<SyncFn>(),
});

/* =====================================================================
 * TEST CONSTANTS
 * ===================================================================== */

const TEST_INCIDENT_ID = '11111111-1111-1111-1111-111111111111';
const TEST_CHANNEL_ID = '22222222-2222-2222-2222-222222222222';
const TEST_USER_ID = '33333333-3333-3333-3333-333333333333';
const TEST_ADMIN_ID = '44444444-4444-4444-4444-444444444444';
const TEST_DISPLAY_NAME = 'Juan Dela Cruz';

const mockChannel = {
  id: TEST_CHANNEL_ID,
  incident_id: TEST_INCIDENT_ID,
  name: `Incident ${TEST_INCIDENT_ID.substring(0, 8)} - COLLISION`,
  status: 'active',
  cf_meeting_id: 'cf-meeting-123',
};

const mockIncidentContext = {
  driver_id: TEST_USER_ID,
  threat_category: 'COLLISION',
};

const mockParticipants = [
  {
    id: TEST_USER_ID,
    name: 'Juan Dela Cruz',
    avatar_url: null,
    role: CommParticipantRole.PEER,
    joined_at: new Date('2026-11-24T10:00:00Z'),
    service_provider: 'angkas',
    service_id: 'DRV-12345',
    rank: null,
    agency: null,
    command_center_id: null,
    command_center_name: null,
  },
];

const mockRadioQueue = [
  {
    queue_id: '55555555-5555-5555-5555-555555555555',
    channel_id: TEST_CHANNEL_ID,
    user_id: TEST_USER_ID,
    user_name: 'Juan Dela Cruz',
    status: 'speaking',
    priority: 200,
    responder_agency: null,
    requested_at: new Date('2026-11-24T10:00:00Z'),
    started_speaking_at: new Date(),
    ended_speaking_at: null,
  },
];

const mockMessages = [
  {
    id: '66666666-6666-6666-6666-666666666666',
    channel_id: TEST_CHANNEL_ID,
    sender_id: TEST_USER_ID,
    content: 'I am approaching the scene.',
    type: 'text',
    created_at: new Date(),
  },
];

/* =====================================================================
 * COMMS SERVICE TESTS
 * ===================================================================== */

describe('CommsService', () => {
  let service: CommsService;
  let mockRepo: MockRepo;
  let mockRealtimeKit: ReturnType<typeof createMockRealtimeKit>;
  let mockEvents: ReturnType<typeof createMockEvents>;

  beforeEach(() => {
    jest.clearAllMocks();
    mockRepo = createMockRepo();
    mockRealtimeKit = createMockRealtimeKit();
    mockEvents = createMockEvents();
    service = new CommsService(
      mockRepo as unknown as ServiceDeps[0],
      mockRealtimeKit as unknown as ServiceDeps[1],
      mockEvents as unknown as ServiceDeps[2],
    );
  });

  describe('handleIncidentCreated', () => {
    test('should create channel, auto-join victim, realtime meeting, and link them', async () => {
      const event = {
        incidentId: TEST_INCIDENT_ID,
        threatType: 'COLLISION',
        driverId: TEST_USER_ID,
      } as unknown as IncidentCreatedPayload;

      mockRepo.createIncidentChannel.mockResolvedValue(TEST_CHANNEL_ID);
      mockRepo.addParticipant.mockResolvedValue(undefined);
      mockRealtimeKit.createMeeting.mockResolvedValue('cf-meeting-123');
      mockRepo.updateCfMeetingId.mockResolvedValue(undefined);

      await service.handleIncidentCreated(event);

      expect(mockRepo.createIncidentChannel).toHaveBeenCalledWith(
        TEST_INCIDENT_ID,
        expect.stringContaining('Incident'),
      );
      // Assert victim is auto-joined
      expect(mockRepo.addParticipant).toHaveBeenCalledWith(
        TEST_CHANNEL_ID,
        TEST_USER_ID,
        CommParticipantRole.PEER,
      );
      expect(mockRealtimeKit.createMeeting).toHaveBeenCalled();
      expect(mockRepo.updateCfMeetingId).toHaveBeenCalledWith(
        TEST_CHANNEL_ID,
        'cf-meeting-123',
      );
    });

    test('should not auto-join if driverId is missing (CENTER_MANUAL)', async () => {
      const event = {
        incidentId: TEST_INCIDENT_ID,
        threatType: 'COLLISION',
        driverId: null,
      } as unknown as IncidentCreatedPayload;

      mockRepo.createIncidentChannel.mockResolvedValue(TEST_CHANNEL_ID);
      mockRealtimeKit.createMeeting.mockResolvedValue('cf-meeting-123');
      mockRepo.updateCfMeetingId.mockResolvedValue(undefined);

      await service.handleIncidentCreated(event);

      expect(mockRepo.createIncidentChannel).toHaveBeenCalled();
      expect(mockRepo.addParticipant).not.toHaveBeenCalled();
      expect(mockRealtimeKit.createMeeting).toHaveBeenCalled();
    });
  });

  describe('getActiveChannel', () => {
    test('should delegate to repository', async () => {
      mockRepo.findActiveChannelByUser.mockResolvedValue({
        channel_id: TEST_CHANNEL_ID,
        incident_id: TEST_INCIDENT_ID,
        channel_name: 'Test Channel',
        incident_status: 'ON_SCENE',
      });

      const result = await service.getActiveChannel(TEST_USER_ID);

      expect(mockRepo.findActiveChannelByUser).toHaveBeenCalledWith(
        TEST_USER_ID,
      );
      expect(result).toEqual(
        expect.objectContaining({
          channel_id: TEST_CHANNEL_ID,
          incident_id: TEST_INCIDENT_ID,
        }),
      );
    });

    test('should return null when no active channel', async () => {
      mockRepo.findActiveChannelByUser.mockResolvedValue(null);

      const result = await service.getActiveChannel(TEST_USER_ID);

      expect(result).toBeNull();
    });
  });

  describe('joinChannel', () => {
    test('should allow DRIVER to join as PEER', async () => {
      mockRepo.findChannelByIncident.mockResolvedValue(mockChannel);
      mockRepo.addParticipant.mockResolvedValue(undefined);
      mockRealtimeKit.generateParticipantToken.mockResolvedValue('token-123');

      const result = await service.joinChannel(
        TEST_INCIDENT_ID,
        TEST_USER_ID,
        Role.DRIVER,
        TEST_DISPLAY_NAME,
      );

      expect(mockRepo.addParticipant).toHaveBeenCalledWith(
        TEST_CHANNEL_ID,
        TEST_USER_ID,
        CommParticipantRole.PEER,
      );
      expect(result).toEqual({
        channelId: TEST_CHANNEL_ID,
        authToken: 'token-123',
      });
    });

    test('should allow RESPONDER to join as RESPONDER', async () => {
      mockRepo.findChannelByIncident.mockResolvedValue(mockChannel);
      mockRepo.addParticipant.mockResolvedValue(undefined);
      mockRealtimeKit.generateParticipantToken.mockResolvedValue('token-123');

      await service.joinChannel(
        TEST_INCIDENT_ID,
        TEST_USER_ID,
        Role.RESPONDER,
        TEST_DISPLAY_NAME,
      );

      expect(mockRepo.addParticipant).toHaveBeenCalledWith(
        TEST_CHANNEL_ID,
        TEST_USER_ID,
        CommParticipantRole.RESPONDER,
      );
    });

    test('should allow ADMIN to join as OBSERVER', async () => {
      mockRepo.findChannelByIncident.mockResolvedValue(mockChannel);
      mockRepo.isAdminAuthorizedForIncident.mockResolvedValue(true);
      mockRepo.addParticipant.mockResolvedValue(undefined);
      mockRealtimeKit.generateParticipantToken.mockResolvedValue('token-123');

      await service.joinChannel(
        TEST_INCIDENT_ID,
        TEST_ADMIN_ID,
        Role.ADMIN,
        'Admin User',
      );

      expect(mockRepo.isAdminAuthorizedForIncident).toHaveBeenCalledWith(
        TEST_INCIDENT_ID,
        TEST_ADMIN_ID,
      );
      expect(mockRepo.addParticipant).toHaveBeenCalledWith(
        TEST_CHANNEL_ID,
        TEST_ADMIN_ID,
        CommParticipantRole.OBSERVER,
      );
    });

    test('should deny unauthorized ADMIN', async () => {
      mockRepo.findChannelByIncident.mockResolvedValue(mockChannel);
      mockRepo.isAdminAuthorizedForIncident.mockResolvedValue(false);

      await expect(
        service.joinChannel(
          TEST_INCIDENT_ID,
          TEST_ADMIN_ID,
          Role.ADMIN,
          'Admin',
        ),
      ).rejects.toThrow('You do not have permission to monitor this incident.');
    });

    test('should throw when channel not found', async () => {
      mockRepo.findChannelByIncident.mockResolvedValue(null);

      await expect(
        service.joinChannel(
          TEST_INCIDENT_ID,
          TEST_USER_ID,
          Role.DRIVER,
          TEST_DISPLAY_NAME,
        ),
      ).rejects.toThrow('No active comms channel for this incident');
    });

    test('should throw when CF meeting not initialized', async () => {
      mockRepo.findChannelByIncident.mockResolvedValue({
        ...mockChannel,
        cf_meeting_id: null,
      });
      mockRepo.addParticipant.mockResolvedValue(undefined);

      await expect(
        service.joinChannel(
          TEST_INCIDENT_ID,
          TEST_USER_ID,
          Role.DRIVER,
          TEST_DISPLAY_NAME,
        ),
      ).rejects.toThrow('Voice channel not initialized');
    });
  });

  describe('getParticipants', () => {
    test('should return participants with ISO joined_at when user is member', async () => {
      mockRepo.isParticipant.mockResolvedValue(true);
      mockRepo.getParticipants.mockResolvedValue(mockParticipants);

      const result = await service.getParticipants(
        TEST_CHANNEL_ID,
        TEST_USER_ID,
      );

      expect(mockRepo.isParticipant).toHaveBeenCalledWith(
        TEST_CHANNEL_ID,
        TEST_USER_ID,
      );
      expect(result[0].joined_at).toBe('2026-11-24T10:00:00.000Z');
      expect(result).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: TEST_USER_ID,
            name: 'Juan Dela Cruz',
            role: CommParticipantRole.PEER,
          }),
        ]),
      );
    });

    test('should throw when user is not a participant', async () => {
      mockRepo.isParticipant.mockResolvedValue(false);

      await expect(
        service.getParticipants(TEST_CHANNEL_ID, TEST_USER_ID),
      ).rejects.toThrow('You are not a participant in this channel');
    });
  });

  describe('getRadioQueue', () => {
    test('should return queue with ISO requested_at when user is member', async () => {
      mockRepo.isParticipant.mockResolvedValue(true);
      mockRepo.getRadioQueue.mockResolvedValue(mockRadioQueue);

      const result = await service.getRadioQueue(TEST_CHANNEL_ID, TEST_USER_ID);

      expect(result[0].requested_at).toBe('2026-11-24T10:00:00.000Z');
      expect(result).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            queue_id: expect.any(String),
            user_id: TEST_USER_ID,
            status: 'speaking',
            priority: 200,
          }),
        ]),
      );
    });

    test('should throw when user is not a participant', async () => {
      mockRepo.isParticipant.mockResolvedValue(false);

      await expect(
        service.getRadioQueue(TEST_CHANNEL_ID, TEST_USER_ID),
      ).rejects.toThrow('You are not a participant in this channel');
    });
  });

  describe('requestMic', () => {
    beforeEach(() => {
      mockRepo.getChannelById.mockResolvedValue(mockChannel);
      mockRepo.getIncidentCommsContext.mockResolvedValue(mockIncidentContext);
      mockRepo.canUserCommunicate.mockResolvedValue(true);
    });

    test('should allow VICTIM of HAZARD to use OPEN_MIC (priority 200)', async () => {
      mockRepo.getIncidentCommsContext.mockResolvedValue({
        ...mockIncidentContext,
        threat_category: 'HAZARD',
      });
      mockRepo.requestMicAtomic.mockResolvedValue(undefined);

      await service.requestMic(
        TEST_CHANNEL_ID,
        TEST_USER_ID,
        Role.DRIVER,
        'OPEN_MIC',
      );

      expect(mockRepo.requestMicAtomic).toHaveBeenCalledWith(
        TEST_CHANNEL_ID,
        TEST_USER_ID,
        200, // victim priority
      );
      expect(mockEvents.emit).toHaveBeenCalledWith(
        CommsEvents.QUEUE_UPDATED,
        expect.objectContaining({ channelId: TEST_CHANNEL_ID }),
      );
    });

    test('should deny OPEN_MIC for non-victim', async () => {
      mockRepo.getIncidentCommsContext.mockResolvedValue({
        ...mockIncidentContext,
        driver_id: 'different-user',
        threat_category: 'HAZARD',
      });

      await expect(
        service.requestMic(
          TEST_CHANNEL_ID,
          TEST_USER_ID,
          Role.DRIVER,
          'OPEN_MIC',
        ),
      ).rejects.toThrow(
        'Open Mic is only permitted for the victim of an active hazard.',
      );
    });

    test('should deny OPEN_MIC for non-HAZARD incident', async () => {
      mockRepo.getIncidentCommsContext.mockResolvedValue({
        ...mockIncidentContext,
        threat_category: 'COLLISION',
      });

      await expect(
        service.requestMic(
          TEST_CHANNEL_ID,
          TEST_USER_ID,
          Role.DRIVER,
          'OPEN_MIC',
        ),
      ).rejects.toThrow(
        'Open Mic is only permitted for the victim of an active hazard.',
      );
    });

    test('should assign RESPONDER priority 100 for PTT', async () => {
      const responderId = '88888888-8888-8888-8888-888888888888';
      mockRepo.requestMicAtomic.mockResolvedValue(undefined);

      await service.requestMic(
        TEST_CHANNEL_ID,
        responderId,
        Role.RESPONDER,
        'PTT',
      );

      expect(mockRepo.requestMicAtomic).toHaveBeenCalledWith(
        TEST_CHANNEL_ID,
        responderId,
        100, // responder priority
      );
    });

    test('should assign PEER priority 10 for PTT', async () => {
      const peerId = '99999999-9999-9999-9999-999999999999';
      mockRepo.requestMicAtomic.mockResolvedValue(undefined);

      await service.requestMic(TEST_CHANNEL_ID, peerId, Role.DRIVER, 'PTT');

      expect(mockRepo.requestMicAtomic).toHaveBeenCalledWith(
        TEST_CHANNEL_ID,
        peerId,
        10, // peer priority
      );
    });

    test('should deny mic when user cannot communicate', async () => {
      mockRepo.canUserCommunicate.mockResolvedValue(false);

      await expect(
        service.requestMic(TEST_CHANNEL_ID, TEST_USER_ID, Role.DRIVER, 'PTT'),
      ).rejects.toThrow('You must be en route or on scene to speak.');
    });

    test('should throw when channel not found', async () => {
      mockRepo.getChannelById.mockResolvedValue(null);

      await expect(
        service.requestMic(TEST_CHANNEL_ID, TEST_USER_ID, Role.DRIVER, 'PTT'),
      ).rejects.toThrow('Channel not found');
    });
  });

  describe('releaseMic', () => {
    test('should call repo and emit queue update', async () => {
      const queueId = '77777777-7777-7777-7777-777777777777';
      mockRepo.releaseMicAtomic.mockResolvedValue(undefined);

      await service.releaseMic(TEST_CHANNEL_ID, queueId);

      expect(mockRepo.releaseMicAtomic).toHaveBeenCalledWith(
        TEST_CHANNEL_ID,
        queueId,
      );
      expect(mockEvents.emit).toHaveBeenCalledWith(
        CommsEvents.QUEUE_UPDATED,
        expect.objectContaining({ channelId: TEST_CHANNEL_ID }),
      );
    });
  });

  describe('sendMessage', () => {
    beforeEach(() => {
      mockRepo.getChannelById.mockResolvedValue(mockChannel);
      mockRepo.canUserCommunicate.mockResolvedValue(true);
    });

    test('should save message and emit event', async () => {
      const message = mockMessages[0];
      mockRepo.saveMessage.mockResolvedValue(message);

      const result = await service.sendMessage(
        TEST_CHANNEL_ID,
        TEST_USER_ID,
        Role.DRIVER,
        'Test message',
      );

      expect(mockRepo.saveMessage).toHaveBeenCalledWith(
        TEST_CHANNEL_ID,
        TEST_USER_ID,
        'Test message',
      );
      expect(mockEvents.emit).toHaveBeenCalledWith(
        CommsEvents.MESSAGE_NEW,
        expect.objectContaining({ channelId: TEST_CHANNEL_ID, message }),
      );
      expect(result).toEqual(message);
    });

    test('should deny message when user cannot communicate', async () => {
      mockRepo.canUserCommunicate.mockResolvedValue(false);

      await expect(
        service.sendMessage(TEST_CHANNEL_ID, TEST_USER_ID, Role.DRIVER, 'Test'),
      ).rejects.toThrow('You must be en route or on scene to chat.');
    });
  });

  describe('getMessageHistory', () => {
    test('should delegate to repository with default limit', async () => {
      mockRepo.getMessageHistory.mockResolvedValue(mockMessages);

      const result = await service.getMessageHistory(TEST_CHANNEL_ID);

      expect(mockRepo.getMessageHistory).toHaveBeenCalledWith(
        TEST_CHANNEL_ID,
        undefined,
      );
      expect(result).toEqual(mockMessages);
    });

    test('should use custom limit when provided', async () => {
      mockRepo.getMessageHistory.mockResolvedValue(mockMessages);

      await service.getMessageHistory(TEST_CHANNEL_ID, 25);

      expect(mockRepo.getMessageHistory).toHaveBeenCalledWith(
        TEST_CHANNEL_ID,
        25,
      );
    });
  });
});

/* =====================================================================
 * COMMS GATEWAY TESTS
 * ===================================================================== */

describe('CommsGateway - WebSocket Auth & Events', () => {
  let gateway: CommsGateway;
  let internals: GatewayInternals;
  let mockServer: MockServer;
  let mockSocket: MockSocket;
  let mockRepo: MockRepo;
  let mockJwt: { verifyAsync: AsyncMock };
  let mockConfig: { getOrThrow: jest.Mock<(key: string) => string> };

  beforeEach(() => {
    jest.clearAllMocks();

    mockServer = {
      use: jest.fn<SyncFn>(),
      to: jest.fn<ChainFn>(),
      emit: jest.fn<SyncFn>(),
    };
    mockServer.to.mockReturnValue(mockServer);

    mockSocket = {
      data: {},
      handshake: {
        query: { channelId: TEST_CHANNEL_ID },
        auth: { token: 'valid-jwt-token' },
        headers: {},
      },
      join: jest.fn<SyncFn>(),
      disconnect: jest.fn<SyncFn>(),
    };

    mockJwt = { verifyAsync: jest.fn<AsyncFn>() };
    mockJwt.verifyAsync.mockResolvedValue({
      sub: TEST_USER_ID,
      role: Role.DRIVER,
    });

    mockConfig = { getOrThrow: jest.fn<(key: string) => string>() };
    mockConfig.getOrThrow.mockReturnValue('secret');

    mockRepo = createMockRepo();
    mockRepo.isParticipant.mockResolvedValue(true);

    gateway = new CommsGateway(
      mockJwt as unknown as GatewayDeps[0],
      mockConfig as unknown as GatewayDeps[1],
      mockRepo as unknown as GatewayDeps[2],
    );

    internals = gateway as unknown as GatewayInternals;
    internals.server = mockServer;
  });

  describe('handleHandshake', () => {
    test('should authenticate and attach user/channel to socket', async () => {
      const next = jest.fn<NextFn>();

      await internals.handleHandshake(mockSocket, next);

      expect(mockJwt.verifyAsync).toHaveBeenCalledWith('valid-jwt-token', {
        secret: 'secret',
      });
      expect(mockRepo.isParticipant).toHaveBeenCalledWith(
        TEST_CHANNEL_ID,
        TEST_USER_ID,
      );
      expect(mockSocket.data.user).toEqual({
        id: TEST_USER_ID,
        role: Role.DRIVER,
      });
      expect(mockSocket.data.channelId).toBe(TEST_CHANNEL_ID);
      expect(next).toHaveBeenCalledWith(); // No error
    });

    test('should reject when channelId is missing', async () => {
      mockSocket.handshake.query = {};
      const next = jest.fn<NextFn>();

      await internals.handleHandshake(mockSocket, next);

      expect(next).toHaveBeenCalledWith(expect.any(Error));
      expect(mockSocket.data.user).toBeUndefined();
    });

    test('should reject when user is not a participant', async () => {
      mockRepo.isParticipant.mockResolvedValue(false);
      const next = jest.fn<NextFn>();

      await internals.handleHandshake(mockSocket, next);

      expect(next).toHaveBeenCalledWith(expect.any(Error));
    });

    test('should reject when JWT is missing', async () => {
      mockSocket.handshake.auth = {};
      mockSocket.handshake.headers = {};
      const next = jest.fn<NextFn>();

      await internals.handleHandshake(mockSocket, next);

      expect(next).toHaveBeenCalledWith(expect.any(Error));
    });
  });

  describe('handleConnection', () => {
    test('should join room if user and channelId are present', () => {
      mockSocket.data = {
        user: { id: TEST_USER_ID, role: Role.DRIVER },
        channelId: TEST_CHANNEL_ID,
      };

      gateway.handleConnection(mockSocket as unknown as GatewaySocket);

      expect(mockSocket.join).toHaveBeenCalledWith(
        `channel:${TEST_CHANNEL_ID}`,
      );
      expect(mockSocket.disconnect).not.toHaveBeenCalled();
    });

    test('should disconnect if user is missing', () => {
      mockSocket.data = { channelId: TEST_CHANNEL_ID };

      gateway.handleConnection(mockSocket as unknown as GatewaySocket);

      expect(mockSocket.disconnect).toHaveBeenCalledWith(true);
      expect(mockSocket.join).not.toHaveBeenCalled();
    });
  });

  describe('event emission', () => {
    test('should emit QUEUE_UPDATED to channel room', () => {
      const payload = {
        channelId: TEST_CHANNEL_ID,
        queue: mockRadioQueue,
      } as unknown as QueueUpdatedPayload;
      const room = `channel:${payload.channelId}`;

      gateway.handleQueueUpdated(payload);

      expect(mockServer.to).toHaveBeenCalledWith(room);
      expect(mockServer.emit).toHaveBeenCalledWith(
        CommsEvents.QUEUE_UPDATED,
        payload.queue,
      );
    });

    test('should emit MESSAGE_NEW to channel room', () => {
      const payload = {
        channelId: TEST_CHANNEL_ID,
        message: mockMessages[0],
      } as unknown as NewMessagePayload;
      const room = `channel:${payload.channelId}`;

      gateway.handleNewMessage(payload);

      expect(mockServer.to).toHaveBeenCalledWith(room);
      expect(mockServer.emit).toHaveBeenCalledWith(
        CommsEvents.MESSAGE_NEW,
        payload.message,
      );
    });
  });
});
