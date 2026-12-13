/**
 * Communications Module Test Suite
 *
 * Covers:
 * - CommsService: channel management, participant handling, PTT queue, messaging,
 *                 channel close on incident termination, explicit leave flow,
 *                 OPEN_MIC vs PTT role design, join gate design
 * - CommsGateway: WebSocket authentication, event emission, channel close
 * - Authorization: role-based access, command center boundaries
 */

import { describe, test, expect, beforeEach, jest } from '@jest/globals';
import { Role } from '../../common/enums/role-enum';
import { CommParticipantRole } from './enums/comms-participant-role.enum';
import { CommsEvents, CommsGateway } from './comms.gateway';
import { CommsService } from './comms.service';
import { IncidentStatus } from '../incidents/enums/incident-status.enum';
import type { IncidentStatusChangedEvent } from '../incidents/events/incident-events';

/* =====================================================================
 * TYPES
 * ===================================================================== */

type ServiceDeps = ConstructorParameters<typeof CommsService>;
type GatewayDeps = ConstructorParameters<typeof CommsGateway>;
type GatewaySocket = Parameters<CommsGateway['handleConnection']>[0];
type QueueUpdatedPayload = Parameters<CommsGateway['handleQueueUpdated']>[0];
type NewMessagePayload = Parameters<CommsGateway['handleNewMessage']>[0];
type ChannelClosedPayload = Parameters<CommsGateway['handleChannelClosed']>[0];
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

interface MockServerInReturn {
  socketsLeave: jest.Mock<ChainFn>;
  disconnectSockets: jest.Mock<(close?: boolean) => void>;
}

interface MockServer {
  use: jest.Mock<SyncFn>;
  to: jest.Mock<ChainFn>;
  in: jest.Mock<(room: string) => MockServerInReturn>;
  emit: jest.Mock<SyncFn>;
}

interface GatewayInternals {
  server: MockServer;
  handleHandshake: (socket: MockSocket, next: NextFn) => Promise<void>;
}

interface MockRepo {
  findChannelByIncident: AsyncMock;
  findChannelByIncidentIncludingArchived: AsyncMock;
  getChannelById: AsyncMock;
  createIncidentChannel: AsyncMock;
  updateCfMeetingId: AsyncMock;
  findActiveChannelByUser: AsyncMock;
  getIncidentCommsContext: AsyncMock;
  canUserJoinChannel: AsyncMock;
  canUserCommunicate: AsyncMock;
  isParticipant: AsyncMock;
  addParticipant: AsyncMock;
  removeParticipant: AsyncMock;
  markAllParticipantsLeft: AsyncMock;
  getParticipants: AsyncMock;
  requestMicAtomic: AsyncMock;
  releaseMicAtomic: AsyncMock;
  cancelPendingMicRequests: AsyncMock;
  getActiveMicRequestForUser: AsyncMock;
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
  findChannelByIncidentIncludingArchived: jest.fn<AsyncFn>(),
  getChannelById: jest.fn<AsyncFn>(),
  createIncidentChannel: jest.fn<AsyncFn>(),
  updateCfMeetingId: jest.fn<AsyncFn>(),
  findActiveChannelByUser: jest.fn<AsyncFn>(),
  getIncidentCommsContext: jest.fn<AsyncFn>(),
  canUserJoinChannel: jest.fn<AsyncFn>().mockResolvedValue(true),
  canUserCommunicate: jest.fn<AsyncFn>(),
  isParticipant: jest.fn<AsyncFn>(),
  addParticipant: jest.fn<AsyncFn>(),
  removeParticipant: jest.fn<AsyncFn>(),
  markAllParticipantsLeft: jest.fn<AsyncFn>().mockResolvedValue([]),
  getParticipants: jest.fn<AsyncFn>(),
  requestMicAtomic: jest.fn<AsyncFn>(),
  releaseMicAtomic: jest.fn<AsyncFn>(),
  cancelPendingMicRequests: jest.fn<AsyncFn>().mockResolvedValue(undefined),
  getActiveMicRequestForUser: jest.fn<AsyncFn>().mockResolvedValue(null),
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
const TEST_RESPONDER_ID = '88888888-8888-8888-8888-888888888888';
const TEST_SUPER_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const TEST_PEER_ID = '99999999-9999-9999-9999-999999999999';
const TEST_DISPLAY_NAME = 'Juan Dela Cruz';

const mockChannel = {
  id: TEST_CHANNEL_ID,
  incident_id: TEST_INCIDENT_ID,
  name: `Incident ${TEST_INCIDENT_ID.substring(0, 8)} - COLLISION`,
  status: 'active',
  closed_at: null,
  cf_meeting_id: 'cf-meeting-123',
};

const mockArchivedChannel = {
  ...mockChannel,
  status: 'archived',
  closed_at: new Date('2026-12-11T00:05:00Z'),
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

  describe('handleIncidentStatusChanged', () => {
    const statusEvent = (status: IncidentStatus): IncidentStatusChangedEvent =>
      ({
        incidentId: TEST_INCIDENT_ID,
        status,
        driverId: TEST_USER_ID,
        claimedById: null,
        updatedAt: new Date().toISOString(),
      }) as unknown as IncidentStatusChangedEvent;

    test.each([
      IncidentStatus.CLAIMED,
      IncidentStatus.EN_ROUTE,
      IncidentStatus.ON_SCENE,
      IncidentStatus.AWAITING_VERIFICATION,
      IncidentStatus.DISPATCHING,
      IncidentStatus.DETECTED,
      IncidentStatus.ESCALATED,
    ])(
      'ignores non-terminal status %s — does not touch the channel',
      async (status) => {
        await service.handleIncidentStatusChanged(statusEvent(status));

        expect(
          mockRepo.findChannelByIncidentIncludingArchived,
        ).not.toHaveBeenCalled();
        expect(mockRepo.cancelPendingMicRequests).not.toHaveBeenCalled();
        expect(mockRepo.markAllParticipantsLeft).not.toHaveBeenCalled();
        expect(mockEvents.emit).not.toHaveBeenCalled();
      },
    );

    test('RESOLVED closes the channel: cancels queue, marks everyone left, emits CHANNEL_CLOSED', async () => {
      mockRepo.findChannelByIncidentIncludingArchived.mockResolvedValue(
        mockChannel,
      );
      mockRepo.markAllParticipantsLeft.mockResolvedValue([
        TEST_USER_ID,
        TEST_ADMIN_ID,
      ]);

      await service.handleIncidentStatusChanged(
        statusEvent(IncidentStatus.RESOLVED),
      );

      expect(
        mockRepo.findChannelByIncidentIncludingArchived,
      ).toHaveBeenCalledWith(TEST_INCIDENT_ID);
      expect(mockRepo.cancelPendingMicRequests).toHaveBeenCalledWith(
        TEST_CHANNEL_ID,
      );
      expect(mockRepo.markAllParticipantsLeft).toHaveBeenCalledWith(
        TEST_CHANNEL_ID,
      );
      expect(mockEvents.emit).toHaveBeenCalledWith(CommsEvents.CHANNEL_CLOSED, {
        channelId: TEST_CHANNEL_ID,
        reason: 'incident_resolved',
      });
    });

    test('CANCELLED closes the channel with reason "incident_cancelled"', async () => {
      mockRepo.findChannelByIncidentIncludingArchived.mockResolvedValue(
        mockChannel,
      );

      await service.handleIncidentStatusChanged(
        statusEvent(IncidentStatus.CANCELLED),
      );

      expect(mockRepo.cancelPendingMicRequests).toHaveBeenCalledWith(
        TEST_CHANNEL_ID,
      );
      expect(mockRepo.markAllParticipantsLeft).toHaveBeenCalledWith(
        TEST_CHANNEL_ID,
      );
      expect(mockEvents.emit).toHaveBeenCalledWith(CommsEvents.CHANNEL_CLOSED, {
        channelId: TEST_CHANNEL_ID,
        reason: 'incident_cancelled',
      });
    });

    test('closes cleanly when the DB trigger already archived the channel (real-world race)', async () => {
      mockRepo.findChannelByIncidentIncludingArchived.mockResolvedValue(
        mockArchivedChannel,
      );
      mockRepo.markAllParticipantsLeft.mockResolvedValue([TEST_USER_ID]);

      await service.handleIncidentStatusChanged(
        statusEvent(IncidentStatus.RESOLVED),
      );

      expect(mockRepo.cancelPendingMicRequests).toHaveBeenCalledWith(
        TEST_CHANNEL_ID,
      );
      expect(mockRepo.markAllParticipantsLeft).toHaveBeenCalledWith(
        TEST_CHANNEL_ID,
      );
      expect(mockEvents.emit).toHaveBeenCalledWith(CommsEvents.CHANNEL_CLOSED, {
        channelId: TEST_CHANNEL_ID,
        reason: 'incident_resolved',
      });
    });

    test('is a no-op when no channel ever existed for this incident', async () => {
      mockRepo.findChannelByIncidentIncludingArchived.mockResolvedValue(null);

      await service.handleIncidentStatusChanged(
        statusEvent(IncidentStatus.RESOLVED),
      );

      expect(mockRepo.cancelPendingMicRequests).not.toHaveBeenCalled();
      expect(mockRepo.markAllParticipantsLeft).not.toHaveBeenCalled();
      expect(mockEvents.emit).not.toHaveBeenCalled();
    });

    test('still emits CHANNEL_CLOSED on a duplicate fire (idempotency)', async () => {
      mockRepo.findChannelByIncidentIncludingArchived.mockResolvedValue(
        mockArchivedChannel,
      );
      mockRepo.markAllParticipantsLeft.mockResolvedValue([]);

      await service.handleIncidentStatusChanged(
        statusEvent(IncidentStatus.RESOLVED),
      );

      expect(mockRepo.cancelPendingMicRequests).toHaveBeenCalledWith(
        TEST_CHANNEL_ID,
      );
      expect(mockEvents.emit).toHaveBeenCalledWith(CommsEvents.CHANNEL_CLOSED, {
        channelId: TEST_CHANNEL_ID,
        reason: 'incident_resolved',
      });
    });

    test('never throws when cleanup fails — incident pipeline must not break', async () => {
      mockRepo.findChannelByIncidentIncludingArchived.mockResolvedValue(
        mockChannel,
      );
      mockRepo.markAllParticipantsLeft.mockRejectedValue(new Error('db down'));

      await expect(
        service.handleIncidentStatusChanged(
          statusEvent(IncidentStatus.RESOLVED),
        ),
      ).resolves.toBeUndefined();

      expect(mockEvents.emit).not.toHaveBeenCalledWith(
        CommsEvents.CHANNEL_CLOSED,
        expect.anything(),
      );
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
    beforeEach(() => {
      mockRepo.findChannelByIncident.mockResolvedValue(mockChannel);
      mockRepo.addParticipant.mockResolvedValue(undefined);
      mockRealtimeKit.generateParticipantToken.mockResolvedValue('token-123');
      mockRepo.canUserJoinChannel.mockResolvedValue(true);
    });

    test('allows a victim driver to join as PEER', async () => {
      const result = await service.joinChannel(
        TEST_INCIDENT_ID,
        TEST_USER_ID,
        Role.DRIVER,
        TEST_DISPLAY_NAME,
      );

      expect(mockRepo.canUserJoinChannel).toHaveBeenCalledWith(
        TEST_INCIDENT_ID,
        TEST_USER_ID,
        Role.DRIVER,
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

    test('allows a responder to join as RESPONDER', async () => {
      await service.joinChannel(
        TEST_INCIDENT_ID,
        TEST_RESPONDER_ID,
        Role.RESPONDER,
        'Responder',
      );

      expect(mockRepo.addParticipant).toHaveBeenCalledWith(
        TEST_CHANNEL_ID,
        TEST_RESPONDER_ID,
        CommParticipantRole.RESPONDER,
      );
    });

    test('allows ADMIN to join as OBSERVER when CC-authorized', async () => {
      mockRepo.isAdminAuthorizedForIncident.mockResolvedValue(true);

      await service.joinChannel(
        TEST_INCIDENT_ID,
        TEST_ADMIN_ID,
        Role.ADMIN,
        'Admin User',
      );

      expect(mockRepo.canUserJoinChannel).toHaveBeenCalledWith(
        TEST_INCIDENT_ID,
        TEST_ADMIN_ID,
        Role.ADMIN,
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

    test('denies ADMIN whose CC is not involved with the incident', async () => {
      mockRepo.isAdminAuthorizedForIncident.mockResolvedValue(false);

      await expect(
        service.joinChannel(
          TEST_INCIDENT_ID,
          TEST_ADMIN_ID,
          Role.ADMIN,
          'Admin',
        ),
      ).rejects.toThrow('You do not have permission to monitor this incident.');
      expect(mockRepo.addParticipant).not.toHaveBeenCalled();
    });

    test('allows SUPER to join as OBSERVER (break-glass, no CC check)', async () => {
      await service.joinChannel(
        TEST_INCIDENT_ID,
        TEST_SUPER_ID,
        Role.SUPER,
        'Super User',
      );

      expect(mockRepo.isAdminAuthorizedForIncident).not.toHaveBeenCalled();
      expect(mockRepo.addParticipant).toHaveBeenCalledWith(
        TEST_CHANNEL_ID,
        TEST_SUPER_ID,
        CommParticipantRole.OBSERVER,
      );
    });

    test('allows a notified peer to join — they need to listen before committing', async () => {
      // canUserJoinChannel returns true when the peer has a live peer_response
      // row in notified / acknowledged / en_route / on_scene. This is the
      // group-decision behaviour: peers listen first, decide later.
      mockRepo.canUserJoinChannel.mockResolvedValue(true);

      const result = await service.joinChannel(
        TEST_INCIDENT_ID,
        TEST_PEER_ID,
        Role.DRIVER,
        'Peer Driver',
      );

      expect(mockRepo.canUserJoinChannel).toHaveBeenCalledWith(
        TEST_INCIDENT_ID,
        TEST_PEER_ID,
        Role.DRIVER,
      );
      expect(mockRepo.addParticipant).toHaveBeenCalledWith(
        TEST_CHANNEL_ID,
        TEST_PEER_ID,
        CommParticipantRole.PEER,
      );
      expect(result.authToken).toBe('token-123');
    });

    test('rejects a peer who was not notified (no peer_response row)', async () => {
      mockRepo.canUserJoinChannel.mockResolvedValue(false);

      await expect(
        service.joinChannel(
          TEST_INCIDENT_ID,
          TEST_PEER_ID,
          Role.DRIVER,
          'Stranger',
        ),
      ).rejects.toThrow(
        'You are not authorized to join this incident comms channel.',
      );
      expect(mockRepo.addParticipant).not.toHaveBeenCalled();
      expect(mockRealtimeKit.generateParticipantToken).not.toHaveBeenCalled();
    });

    test('rejects a peer who already stood down', async () => {
      mockRepo.canUserJoinChannel.mockResolvedValue(false);

      await expect(
        service.joinChannel(
          TEST_INCIDENT_ID,
          TEST_PEER_ID,
          Role.DRIVER,
          'Ex-Peer',
        ),
      ).rejects.toThrow(
        'You are not authorized to join this incident comms channel.',
      );
    });

    test('throws 404 when the channel is archived', async () => {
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

    test('throws 404 when the CF meeting is missing', async () => {
      mockRepo.findChannelByIncident.mockResolvedValue({
        ...mockChannel,
        cf_meeting_id: null,
      });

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

  describe('leaveChannel', () => {
    beforeEach(() => {
      mockRepo.getChannelById.mockResolvedValue(mockChannel);
      mockRepo.isParticipant.mockResolvedValue(true);
    });

    test('removes participant and emits no queue update when no mic activity', async () => {
      mockRepo.getActiveMicRequestForUser.mockResolvedValue(null);

      await service.leaveChannel(TEST_CHANNEL_ID, TEST_USER_ID);

      expect(mockRepo.removeParticipant).toHaveBeenCalledWith(
        TEST_CHANNEL_ID,
        TEST_USER_ID,
      );
      expect(mockRepo.releaseMicAtomic).not.toHaveBeenCalled();
      expect(mockRepo.cancelPendingMicRequests).not.toHaveBeenCalled();
      expect(mockEvents.emit).not.toHaveBeenCalled();
    });

    test('releases a speaking mic so the next in line is promoted, then cancels residual requests', async () => {
      mockRepo.getActiveMicRequestForUser.mockResolvedValue({
        id: 'queue-1',
        status: 'speaking',
      });
      mockRepo.releaseMicAtomic.mockResolvedValue(undefined);
      mockRepo.cancelPendingMicRequests.mockResolvedValue(undefined);
      mockRepo.getRadioQueue.mockResolvedValue([]);

      await service.leaveChannel(TEST_CHANNEL_ID, TEST_USER_ID);

      expect(mockRepo.releaseMicAtomic).toHaveBeenCalledWith(
        TEST_CHANNEL_ID,
        'queue-1',
      );
      expect(mockRepo.cancelPendingMicRequests).toHaveBeenCalledWith(
        TEST_CHANNEL_ID,
        TEST_USER_ID,
      );
      expect(mockRepo.removeParticipant).toHaveBeenCalledWith(
        TEST_CHANNEL_ID,
        TEST_USER_ID,
      );
      expect(mockEvents.emit).toHaveBeenCalledWith(
        CommsEvents.QUEUE_UPDATED,
        expect.objectContaining({ channelId: TEST_CHANNEL_ID }),
      );
    });

    test('cancels a pending (requested) mic without releasing', async () => {
      mockRepo.getActiveMicRequestForUser.mockResolvedValue({
        id: 'queue-2',
        status: 'requested',
      });
      mockRepo.cancelPendingMicRequests.mockResolvedValue(undefined);
      mockRepo.getRadioQueue.mockResolvedValue([]);

      await service.leaveChannel(TEST_CHANNEL_ID, TEST_USER_ID);

      expect(mockRepo.releaseMicAtomic).not.toHaveBeenCalled();
      expect(mockRepo.cancelPendingMicRequests).toHaveBeenCalledWith(
        TEST_CHANNEL_ID,
        TEST_USER_ID,
      );
      expect(mockRepo.removeParticipant).toHaveBeenCalledWith(
        TEST_CHANNEL_ID,
        TEST_USER_ID,
      );
      expect(mockEvents.emit).toHaveBeenCalledWith(
        CommsEvents.QUEUE_UPDATED,
        expect.objectContaining({ channelId: TEST_CHANNEL_ID }),
      );
    });

    test('is idempotent when the user is not a participant', async () => {
      mockRepo.isParticipant.mockResolvedValue(false);

      await service.leaveChannel(TEST_CHANNEL_ID, TEST_USER_ID);

      expect(mockRepo.getActiveMicRequestForUser).not.toHaveBeenCalled();
      expect(mockRepo.removeParticipant).not.toHaveBeenCalled();
      expect(mockRepo.releaseMicAtomic).not.toHaveBeenCalled();
      expect(mockRepo.cancelPendingMicRequests).not.toHaveBeenCalled();
      expect(mockEvents.emit).not.toHaveBeenCalled();
    });

    test('throws 404 when the channel does not exist', async () => {
      mockRepo.getChannelById.mockResolvedValue(null);

      await expect(
        service.leaveChannel(TEST_CHANNEL_ID, TEST_USER_ID),
      ).rejects.toThrow('Channel not found');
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

  describe('requestMic — OPEN_MIC', () => {
    beforeEach(() => {
      mockRepo.getChannelById.mockResolvedValue(mockChannel);
      mockRepo.getIncidentCommsContext.mockResolvedValue(mockIncidentContext);
      mockRepo.canUserCommunicate.mockResolvedValue(true);
      mockRepo.requestMicAtomic.mockResolvedValue(undefined);
    });

    test('victim of a non-HAZARD incident can OPEN_MIC (priority 200)', async () => {
      // mockIncidentContext: driver_id = TEST_USER_ID, threat_category = 'COLLISION'
      await service.requestMic(
        TEST_CHANNEL_ID,
        TEST_USER_ID,
        Role.DRIVER,
        'OPEN_MIC',
      );

      expect(mockRepo.requestMicAtomic).toHaveBeenCalledWith(
        TEST_CHANNEL_ID,
        TEST_USER_ID,
        200,
      );
      expect(mockEvents.emit).toHaveBeenCalledWith(
        CommsEvents.QUEUE_UPDATED,
        expect.objectContaining({ channelId: TEST_CHANNEL_ID }),
      );
    });

    test('victim of a HAZARD incident can still OPEN_MIC (priority 200)', async () => {
      mockRepo.getIncidentCommsContext.mockResolvedValue({
        ...mockIncidentContext,
        threat_category: 'HAZARD',
      });

      await service.requestMic(
        TEST_CHANNEL_ID,
        TEST_USER_ID,
        Role.DRIVER,
        'OPEN_MIC',
      );

      expect(mockRepo.requestMicAtomic).toHaveBeenCalledWith(
        TEST_CHANNEL_ID,
        TEST_USER_ID,
        200,
      );
    });

    test('responder can OPEN_MIC (priority 100)', async () => {
      await service.requestMic(
        TEST_CHANNEL_ID,
        TEST_RESPONDER_ID,
        Role.RESPONDER,
        'OPEN_MIC',
      );

      expect(mockRepo.requestMicAtomic).toHaveBeenCalledWith(
        TEST_CHANNEL_ID,
        TEST_RESPONDER_ID,
        100,
      );
    });

    test('admin can OPEN_MIC (priority 100)', async () => {
      await service.requestMic(
        TEST_CHANNEL_ID,
        TEST_ADMIN_ID,
        Role.ADMIN,
        'OPEN_MIC',
      );

      expect(mockRepo.requestMicAtomic).toHaveBeenCalledWith(
        TEST_CHANNEL_ID,
        TEST_ADMIN_ID,
        100,
      );
    });

    test('super can OPEN_MIC (priority 100)', async () => {
      await service.requestMic(
        TEST_CHANNEL_ID,
        TEST_SUPER_ID,
        Role.SUPER,
        'OPEN_MIC',
      );

      expect(mockRepo.requestMicAtomic).toHaveBeenCalledWith(
        TEST_CHANNEL_ID,
        TEST_SUPER_ID,
        100,
      );
    });

    test('peer driver cannot OPEN_MIC — PTT only', async () => {
      await expect(
        service.requestMic(
          TEST_CHANNEL_ID,
          TEST_PEER_ID,
          Role.DRIVER,
          'OPEN_MIC',
        ),
      ).rejects.toThrow(
        'Open Mic is only permitted for the victim and responders.',
      );
      expect(mockRepo.requestMicAtomic).not.toHaveBeenCalled();
    });
  });

  describe('requestMic — PTT', () => {
    beforeEach(() => {
      mockRepo.getChannelById.mockResolvedValue(mockChannel);
      mockRepo.getIncidentCommsContext.mockResolvedValue(mockIncidentContext);
      mockRepo.canUserCommunicate.mockResolvedValue(true);
      mockRepo.requestMicAtomic.mockResolvedValue(undefined);
    });

    test('victim gets priority 200 for PTT', async () => {
      await service.requestMic(
        TEST_CHANNEL_ID,
        TEST_USER_ID,
        Role.DRIVER,
        'PTT',
      );

      expect(mockRepo.requestMicAtomic).toHaveBeenCalledWith(
        TEST_CHANNEL_ID,
        TEST_USER_ID,
        200,
      );
    });

    test('responder gets priority 100 for PTT', async () => {
      await service.requestMic(
        TEST_CHANNEL_ID,
        TEST_RESPONDER_ID,
        Role.RESPONDER,
        'PTT',
      );

      expect(mockRepo.requestMicAtomic).toHaveBeenCalledWith(
        TEST_CHANNEL_ID,
        TEST_RESPONDER_ID,
        100,
      );
    });

    test('peer gets priority 10 for PTT', async () => {
      await service.requestMic(
        TEST_CHANNEL_ID,
        TEST_PEER_ID,
        Role.DRIVER,
        'PTT',
      );

      expect(mockRepo.requestMicAtomic).toHaveBeenCalledWith(
        TEST_CHANNEL_ID,
        TEST_PEER_ID,
        10,
      );
    });

    test('a notified peer cannot PTT — canUserCommunicate blocks it', async () => {
      mockRepo.canUserCommunicate.mockResolvedValue(false);

      await expect(
        service.requestMic(TEST_CHANNEL_ID, TEST_PEER_ID, Role.DRIVER, 'PTT'),
      ).rejects.toThrow('You must be en route or on scene to speak.');
      expect(mockRepo.requestMicAtomic).not.toHaveBeenCalled();
    });
  });

  describe('requestMic — shared gates', () => {
    beforeEach(() => {
      mockRepo.getChannelById.mockResolvedValue(mockChannel);
      mockRepo.getIncidentCommsContext.mockResolvedValue(mockIncidentContext);
      mockRepo.canUserCommunicate.mockResolvedValue(true);
      mockRepo.requestMicAtomic.mockResolvedValue(undefined);
    });

    test('denies any mode when user cannot communicate', async () => {
      mockRepo.canUserCommunicate.mockResolvedValue(false);

      await expect(
        service.requestMic(TEST_CHANNEL_ID, TEST_USER_ID, Role.DRIVER, 'PTT'),
      ).rejects.toThrow('You must be en route or on scene to speak.');
      await expect(
        service.requestMic(
          TEST_CHANNEL_ID,
          TEST_USER_ID,
          Role.DRIVER,
          'OPEN_MIC',
        ),
      ).rejects.toThrow('You must be en route or on scene to speak.');
      expect(mockRepo.requestMicAtomic).not.toHaveBeenCalled();
    });

    test('throws when channel not found', async () => {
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

    test('a notified peer who joined cannot send chat yet', async () => {
      mockRepo.canUserCommunicate.mockResolvedValue(false);

      await expect(
        service.sendMessage(TEST_CHANNEL_ID, TEST_PEER_ID, Role.DRIVER, 'Hi'),
      ).rejects.toThrow('You must be en route or on scene to chat.');
      expect(mockRepo.saveMessage).not.toHaveBeenCalled();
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
  let inReturn: MockServerInReturn;

  beforeEach(() => {
    jest.clearAllMocks();

    inReturn = {
      socketsLeave: jest.fn<ChainFn>(),
      disconnectSockets: jest.fn<(close?: boolean) => void>(),
    };

    mockServer = {
      use: jest.fn<SyncFn>(),
      to: jest.fn<ChainFn>(),
      in: jest.fn<(room: string) => MockServerInReturn>(() => inReturn),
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
      expect(next).toHaveBeenCalledWith();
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

    test('handleChannelClosed emits CHANNEL_CLOSED and disconnects every socket in the room', () => {
      const payload = {
        channelId: TEST_CHANNEL_ID,
        reason: 'incident_resolved',
      } as unknown as ChannelClosedPayload;
      const room = `channel:${payload.channelId}`;

      gateway.handleChannelClosed(payload);

      expect(mockServer.to).toHaveBeenCalledWith(room);
      expect(mockServer.emit).toHaveBeenCalledWith(
        CommsEvents.CHANNEL_CLOSED,
        payload,
      );
      expect(mockServer.in).toHaveBeenCalledWith(room);
      expect(inReturn.disconnectSockets).toHaveBeenCalledWith(true);
    });

    test('handleChannelClosed passes reason "incident_cancelled" through verbatim', () => {
      gateway.handleChannelClosed({
        channelId: TEST_CHANNEL_ID,
        reason: 'incident_cancelled',
      });

      expect(mockServer.emit).toHaveBeenCalledWith(CommsEvents.CHANNEL_CLOSED, {
        channelId: TEST_CHANNEL_ID,
        reason: 'incident_cancelled',
      });
    });
  });
});
