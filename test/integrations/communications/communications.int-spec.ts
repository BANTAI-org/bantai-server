import {
  describe,
  test,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  jest,
} from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitter2, EventEmitterModule } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';

import { DatabaseService } from '../../../src/database/database.service';
import { CommunicationsModule } from '../../../src/modules/communications/comms.module';
import { CommsService } from '../../../src/modules/communications/comms.service';
import { CommsRepository } from '../../../src/modules/communications/comms.repository';
import { RealtimeKitService } from '../../../src/modules/communications/realtimekit.service';
import { CommParticipantRole } from '../../../src/modules/communications/enums/comms-participant-role.enum';
import { Role } from '../../../src/common/enums/role-enum';
import { IncidentEvents } from '../../../src/modules/incidents/events/incident-events';
import { IncidentStatus } from '../../../src/modules/incidents/enums/incident-status.enum';
import { ThreatType } from '../../../src/modules/incidents/enums/threat-type.enum';

const CC_1_ID = randomUUID();
const CC_2_ID = randomUUID();
const VICTIM_ID = randomUUID();
const RESPONDER_ID = randomUUID();
const ADMIN_CC1_ID = randomUUID();
const ADMIN_CC2_ID = randomUUID();
const PEER_1_ID = randomUUID();
const PEER_2_ID = randomUUID();

const INCIDENT_ID = randomUUID();
const OTHER_INCIDENT_ID = randomUUID();

describe('Communications Module (integration)', () => {
  let moduleRef: TestingModule;
  let service: CommsService;
  let repo: CommsRepository;
  let db: DatabaseService;
  let events: EventEmitter2;

  const mockRealtimeKit = {
    createMeeting: jest.fn<RealtimeKitService['createMeeting']>(),
    generateParticipantToken:
      jest.fn<RealtimeKitService['generateParticipantToken']>(),
    removeParticipant: jest.fn<RealtimeKitService['removeParticipant']>(),
  };

  // ---------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------
  beforeAll(async () => {
    mockRealtimeKit.createMeeting.mockResolvedValue('cf-meeting-id-123');
    mockRealtimeKit.generateParticipantToken.mockResolvedValue(
      'mock-auth-token',
    );
    mockRealtimeKit.removeParticipant.mockResolvedValue(undefined);

    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, envFilePath: '.env.test' }),
        EventEmitterModule.forRoot(),
        CommunicationsModule,
      ],
    })
      .overrideProvider(RealtimeKitService)
      .useValue(mockRealtimeKit)
      .compile();
    await moduleRef.init();

    service = moduleRef.get(CommsService);
    repo = moduleRef.get(CommsRepository);
    db = moduleRef.get(DatabaseService);
    events = moduleRef.get(EventEmitter2);

    await db.query(
      `TRUNCATE comm_radio_queue, comm_message, comm_participant, comm_channel, incident, user_account, command_center CASCADE`,
    );
    await seedFixtures();
  });

  afterAll(async () => {
    await db.query(
      `TRUNCATE comm_radio_queue, comm_message, comm_participant, comm_channel, incident, user_account, command_center CASCADE`,
    );
    await moduleRef.close();
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    // Clean up runtime state but keep the seeded fixtures
    await db.query(
      `TRUNCATE comm_radio_queue, comm_message, comm_participant, comm_channel CASCADE`,
    );

    // Reset incident states
    await db.query(
      `UPDATE incident SET status = 'DISPATCHING', threat_level = 'CLEAR', updated_at = now() WHERE id = ANY($1::uuid[])`,
      [[INCIDENT_ID]],
    );

    // Remove any peer responses to reset commitment gates
    await db.query(`DELETE FROM incident_peer_response`);
  });

  // ---------------------------------------------------------------------
  // Seeding Helpers
  // ---------------------------------------------------------------------
  async function seedFixtures() {
    // Command Centers
    await db.query(
      `INSERT INTO command_center (id, name, type, branch, location) VALUES
       ($1, 'CC One', 'police_station', 'Main', ST_SetSRID(ST_MakePoint(121.0, 14.6), 4326)::geography),
       ($2, 'CC Two', 'police_station', 'Main', ST_SetSRID(ST_MakePoint(121.0, 14.6), 4326)::geography)`,
      [CC_1_ID, CC_2_ID],
    );

    // Users
    await db.query(
      `INSERT INTO user_account (id, f_name, l_name, email, role, password_hash, command_center_id) VALUES
       ($1, 'John', 'Victim', 'victim@test.com', 'driver', 'hash', NULL),
       ($2, 'Alice', 'Responder', 'alice@test.com', 'responder', 'hash', $3),
       ($4, 'Admin', 'One', 'admin1@test.com', 'admin', 'hash', $5),
       ($6, 'Admin', 'Two', 'admin2@test.com', 'admin', 'hash', $7),
       ($8, 'Pat', 'Peer One', 'peer1@test.com', 'driver', 'hash', NULL),
       ($9, 'Pete', 'Peer Two', 'peer2@test.com', 'driver', 'hash', NULL)`,
      [
        VICTIM_ID,
        RESPONDER_ID,
        CC_1_ID,
        ADMIN_CC1_ID,
        CC_1_ID,
        ADMIN_CC2_ID,
        CC_2_ID,
        PEER_1_ID,
        PEER_2_ID,
      ],
    );

    // Profiles (Driver + Responder)
    await db.query(
      `INSERT INTO d_profile (user_id, service_provider, service_id, blood_type, license_number, license_expires_at, years_riding, vehicle_model, vehicle_color, medical_conditions, data_sharing_consented_at, duty_status) VALUES
       ($1, 'angkas', 'ANG-1', 'O+', 'A-AT', '2030-01-01', 5, 'Honda', 'Black', 'None', now(), 'on_duty'),
       ($2, 'joyride', 'JOY-1', 'A+', 'A-AT', '2030-01-01', 2, 'Yamaha', 'White', 'None', now(), 'on_duty'),
       ($3, 'move_it', 'MOV-1', 'B+', 'A-AT', '2030-01-01', 2, 'Yamaha', 'Red', 'None', now(), 'on_duty')`,
      [VICTIM_ID, PEER_1_ID, PEER_2_ID],
    );
    await db.query(
      `INSERT INTO r_profile (user_id, agency, availability, call_sign, rank) VALUES
       ($1, 'police', 'on_duty', 'PCPT-1', 'PCPT')`,
      [RESPONDER_ID],
    );

    // Incidents
    await db.query(
      `INSERT INTO incident (id, driver_id, location, trigger_source, threat_type, threat_category, threat_level, severity, status) VALUES
       ($1, $2, ST_SetSRID(ST_MakePoint(121.0, 14.6), 4326)::geography, 'MANUAL_SOS', 'COLLISION', 'ASSIST', 'CLEAR', 'MINOR', 'DISPATCHING'),
       ($3, $2, ST_SetSRID(ST_MakePoint(121.0, 14.6), 4326)::geography, 'MANUAL_SOS', 'COLLISION', 'ASSIST', 'CLEAR', 'MINOR', 'DISPATCHING')`,
      [INCIDENT_ID, VICTIM_ID, OTHER_INCIDENT_ID],
    );
  }

  async function getChannelId(incidentId: string): Promise<string | null> {
    const { rows } = await db.query<{ id: string }>(
      `SELECT id FROM comm_channel WHERE incident_id = $1::uuid`,
      [incidentId],
    );
    return rows[0]?.id || null;
  }

  // ---------------------------------------------------------------------
  // 1. Channel Lifecycle (Events)
  // ---------------------------------------------------------------------
  describe('Channel Lifecycle', () => {
    test('auto-creates channel and adds victim on IncidentEvents.CREATED', async () => {
      // Manually trigger the event that IncidentService would normally emit
      await events.emitAsync(IncidentEvents.CREATED, {
        incidentId: INCIDENT_ID,
        driverId: VICTIM_ID,
        threatType: ThreatType.COLLISION,
      });

      const channelId = await getChannelId(INCIDENT_ID);
      expect(channelId).toBeDefined();
      expect(mockRealtimeKit.createMeeting).toHaveBeenCalledTimes(1);

      // Verify victim was auto-added
      const isParticipant = await repo.isParticipant(channelId!, VICTIM_ID);
      expect(isParticipant).toBe(true);

      // Verify cf_meeting_id is saved
      const { rows: channelRows } = await db.query<{ cf_meeting_id: string }>(
        `SELECT cf_meeting_id FROM comm_channel WHERE id = $1::uuid`,
        [channelId],
      );
      expect(channelRows[0].cf_meeting_id).toBe('cf-meeting-id-123');
    });

    test('archives channel and removes participants on IncidentEvents.STATUS_CHANGED (RESOLVED)', async () => {
      const channelId = await repo.createIncidentChannel(
        OTHER_INCIDENT_ID,
        'Test',
      );
      await repo.addParticipant(channelId, VICTIM_ID, CommParticipantRole.PEER);

      await db.query(
        `UPDATE incident SET status = 'CLAIMED', claimed_by_id = $2 WHERE id = $1`,
        [OTHER_INCIDENT_ID, RESPONDER_ID],
      );
      await db.query(`UPDATE incident SET status = 'EN_ROUTE' WHERE id = $1`, [
        OTHER_INCIDENT_ID,
      ]);
      await db.query(`UPDATE incident SET status = 'ON_SCENE' WHERE id = $1`, [
        OTHER_INCIDENT_ID,
      ]);
      await db.query(
        `UPDATE incident SET status = 'RESOLVED', outcome = 'confirmed' WHERE id = $1`,
        [OTHER_INCIDENT_ID],
      );

      await events.emitAsync(IncidentEvents.STATUS_CHANGED, {
        incidentId: OTHER_INCIDENT_ID,
        status: IncidentStatus.RESOLVED,
        driverId: VICTIM_ID,
        claimedById: RESPONDER_ID,
      });

      const { rows: channelRows } = await db.query<{ status: string }>(
        `SELECT status FROM comm_channel WHERE id = $1::uuid`,
        [channelId],
      );
      expect(channelRows[0].status).toBe('archived');

      const isParticipant = await repo.isParticipant(channelId, VICTIM_ID);
      expect(isParticipant).toBe(false);
    });
  });

  // ---------------------------------------------------------------------
  // 2. Join Channel & Permissions
  // ---------------------------------------------------------------------
  describe('joinChannel', () => {
    let channelId: string;

    beforeEach(async () => {
      channelId = await repo.createIncidentChannel(INCIDENT_ID, 'Test');
      await repo.updateCfMeetingId(channelId, 'cf-meeting-id-123');
      await db.query(
        `UPDATE incident SET status = 'DISPATCHING' WHERE id = $1`,
        [INCIDENT_ID],
      );
    });

    test('victim can join, gets rich profile and custom data threading', async () => {
      const result = await service.joinChannel(
        INCIDENT_ID,
        VICTIM_ID,
        Role.DRIVER,
        'John Victim',
      );

      expect(result.channelId).toBe(channelId);
      expect(result.authToken).toBe('mock-auth-token');
      expect(result.profile).toBeDefined();
      expect(result.profile?.name).toBe('John Victim');
      expect(result.profile?.role).toBe(CommParticipantRole.PEER);

      // Ensure custom data was threaded to RealtimeKit
      expect(mockRealtimeKit.generateParticipantToken).toHaveBeenCalledWith(
        'cf-meeting-id-123',
        VICTIM_ID,
        'John Victim',
        expect.objectContaining({
          name: 'John Victim',
          role: CommParticipantRole.PEER,
        }),
      );
    });

    test('responder can join', async () => {
      const result = await service.joinChannel(
        INCIDENT_ID,
        RESPONDER_ID,
        Role.RESPONDER,
        'Alice Responder',
      );
      expect(result.channelId).toBe(channelId);
      expect(result.profile?.role).toBe(CommParticipantRole.RESPONDER);
    });

    test('admin of owning CC can join', async () => {
      // Escalate incident to CC1 so admin of CC1 is authorized
      await db.query(
        `INSERT INTO incident_escalation (incident_id, command_center_id, reason) VALUES ($1, $2, 'MANUAL_INTERVENTION')`,
        [INCIDENT_ID, CC_1_ID],
      );

      const result = await service.joinChannel(
        INCIDENT_ID,
        ADMIN_CC1_ID,
        Role.ADMIN,
        'Admin One',
      );
      expect(result.channelId).toBe(channelId);
      expect(result.profile?.role).toBe(CommParticipantRole.OBSERVER);
    });

    test('admin of different CC is forbidden', async () => {
      // Incident is escalated to CC1, but Admin is from CC2
      await db.query(
        `INSERT INTO incident_escalation (incident_id, command_center_id, reason) VALUES ($1, $2, 'MANUAL_INTERVENTION')`,
        [INCIDENT_ID, CC_1_ID],
      );

      await expect(
        service.joinChannel(INCIDENT_ID, ADMIN_CC2_ID, Role.ADMIN, 'Admin Two'),
      ).rejects.toThrow(ForbiddenException);
    });

    test('unrelated driver (stranger) is forbidden', async () => {
      await expect(
        service.joinChannel(INCIDENT_ID, PEER_1_ID, Role.DRIVER, 'Pat'),
      ).rejects.toThrow(ForbiddenException);
    });

    test('peer notified can join', async () => {
      await db.query(
        `INSERT INTO incident_peer_response (incident_id, peer_driver_id, status) VALUES ($1, $2, 'notified')`,
        [INCIDENT_ID, PEER_1_ID],
      );

      const result = await service.joinChannel(
        INCIDENT_ID,
        PEER_1_ID,
        Role.DRIVER,
        'Pat Peer',
      );
      expect(result.channelId).toBe(channelId);
    });

    test('peer committed to another incident is rejected (409 Conflict)', async () => {
      // Peer is notified on current incident
      await db.query(
        `INSERT INTO incident_peer_response (incident_id, peer_driver_id, status) VALUES ($1, $2, 'notified')`,
        [INCIDENT_ID, PEER_1_ID],
      );
      // Peer is en_route to a different incident
      await db.query(
        `INSERT INTO incident_peer_response (incident_id, peer_driver_id, status) VALUES ($1, $2, 'en_route')`,
        [OTHER_INCIDENT_ID, PEER_1_ID],
      );

      await expect(
        service.joinChannel(INCIDENT_ID, PEER_1_ID, Role.DRIVER, 'Pat'),
      ).rejects.toThrow(ConflictException);
    });
  });

  // ---------------------------------------------------------------------
  // 3. Messaging (Chat)
  // ---------------------------------------------------------------------
  describe('sendMessage', () => {
    let channelId: string;

    beforeEach(async () => {
      channelId = await repo.createIncidentChannel(INCIDENT_ID, 'Test');
      await repo.updateCfMeetingId(channelId, 'cf-meeting-id-123');
    });

    test('responder can send message', async () => {
      await repo.addParticipant(
        channelId,
        RESPONDER_ID,
        CommParticipantRole.RESPONDER,
      );

      const msg = await service.sendMessage(
        channelId,
        RESPONDER_ID,
        Role.RESPONDER,
        'En route to your location.',
      );

      expect(msg.content).toBe('En route to your location.');
      expect(msg.sender_id).toBe(RESPONDER_ID);

      const { rows: dbMsgs } = await db.query<{ content: string }>(
        `SELECT content FROM comm_message WHERE id = $1`,
        [msg.id],
      );
      expect(dbMsgs[0].content).toBe('En route to your location.');
    });

    test('peer notified cannot send message', async () => {
      await db.query(
        `INSERT INTO incident_peer_response (incident_id, peer_driver_id, status) VALUES ($1, $2, 'notified')`,
        [INCIDENT_ID, PEER_1_ID],
      );
      await repo.addParticipant(channelId, PEER_1_ID, CommParticipantRole.PEER);

      await expect(
        service.sendMessage(channelId, PEER_1_ID, Role.DRIVER, 'Hello?'),
      ).rejects.toThrow(ForbiddenException);
    });

    test('peer en_route can send message', async () => {
      await db.query(
        `INSERT INTO incident_peer_response (incident_id, peer_driver_id, status) VALUES ($1, $2, 'en_route')`,
        [INCIDENT_ID, PEER_1_ID],
      );
      await repo.addParticipant(channelId, PEER_1_ID, CommParticipantRole.PEER);

      const msg = await service.sendMessage(
        channelId,
        PEER_1_ID,
        Role.DRIVER,
        'I am 2 minutes away.',
      );
      expect(msg.content).toBe('I am 2 minutes away.');
    });
  });

  // ---------------------------------------------------------------------
  // 4. Radio Queue (PTT)
  // ---------------------------------------------------------------------
  describe('requestMic & releaseMic', () => {
    let channelId: string;

    beforeEach(async () => {
      channelId = await repo.createIncidentChannel(INCIDENT_ID, 'Test');
      await repo.updateCfMeetingId(channelId, 'cf-meeting-id-123');
      // Add victim and responder to the channel
      await repo.addParticipant(channelId, VICTIM_ID, CommParticipantRole.PEER);
      await repo.addParticipant(
        channelId,
        RESPONDER_ID,
        CommParticipantRole.RESPONDER,
      );
    });

    test('victim gets priority 200, responder gets priority 100', async () => {
      await service.requestMic(channelId, RESPONDER_ID, Role.RESPONDER, 'PTT');
      await service.requestMic(channelId, VICTIM_ID, Role.DRIVER, 'OPEN_MIC');

      const queue = await repo.getRadioQueue(channelId);
      // Victim (200) should be speaking, Responder (100) should be requested
      expect(queue).toHaveLength(2);
      expect(queue[0].user_id).toBe(VICTIM_ID);
      expect(queue[0].status).toBe('speaking');
      expect(queue[1].user_id).toBe(RESPONDER_ID);
      expect(queue[1].status).toBe('requested');
    });

    test('releasing mic promotes next in queue', async () => {
      // Request in order: Responder then Victim
      await service.requestMic(channelId, RESPONDER_ID, Role.RESPONDER, 'PTT');
      await service.requestMic(channelId, VICTIM_ID, Role.DRIVER, 'PTT');

      // Victim is speaking. Find their queue ID.
      let queue = await repo.getRadioQueue(channelId);
      const victimQueueId = queue.find(
        (q) => q.user_id === VICTIM_ID,
      )!.queue_id;

      await service.releaseMic(channelId, victimQueueId);

      // Now Responder should be speaking
      queue = await repo.getRadioQueue(channelId);
      expect(queue).toHaveLength(1);
      expect(queue[0].user_id).toBe(RESPONDER_ID);
      expect(queue[0].status).toBe('speaking');
    });

    test('peer cannot request OPEN_MIC', async () => {
      await db.query(
        `INSERT INTO incident_peer_response (incident_id, peer_driver_id, status) VALUES ($1, $2, 'en_route')`,
        [INCIDENT_ID, PEER_1_ID],
      );
      await repo.addParticipant(channelId, PEER_1_ID, CommParticipantRole.PEER);

      await expect(
        service.requestMic(channelId, PEER_1_ID, Role.DRIVER, 'OPEN_MIC'),
      ).rejects.toThrow(ForbiddenException);
    });

    test('peer en_route can request PTT', async () => {
      await db.query(
        `INSERT INTO incident_peer_response (incident_id, peer_driver_id, status) VALUES ($1, $2, 'en_route')`,
        [INCIDENT_ID, PEER_1_ID],
      );
      await repo.addParticipant(channelId, PEER_1_ID, CommParticipantRole.PEER);

      await service.requestMic(channelId, PEER_1_ID, Role.DRIVER, 'PTT');

      const queue = await repo.getRadioQueue(channelId);
      const peerRequest = queue.find((q) => q.user_id === PEER_1_ID);
      expect(peerRequest).toBeDefined();
    });
  });

  // ---------------------------------------------------------------------
  // 5. Leave Channel Cleanup
  // ---------------------------------------------------------------------
  describe('leaveChannel', () => {
    let channelId: string;

    beforeEach(async () => {
      channelId = await repo.createIncidentChannel(INCIDENT_ID, 'Test');
      await repo.addParticipant(
        channelId,
        RESPONDER_ID,
        CommParticipantRole.RESPONDER,
      );
    });

    test('removes participant from roster', async () => {
      await service.leaveChannel(channelId, RESPONDER_ID);

      const isParticipant = await repo.isParticipant(channelId, RESPONDER_ID);
      expect(isParticipant).toBe(false);
    });

    it('releases active mic if speaking on leave', async () => {
      await service.requestMic(channelId, RESPONDER_ID, Role.RESPONDER, 'PTT');

      // Verify speaking
      let queue = await repo.getRadioQueue(channelId);
      expect(queue[0].status).toBe('speaking');

      await service.leaveChannel(channelId, RESPONDER_ID);

      // Queue should be empty/declined
      queue = await repo.getRadioQueue(channelId);
      expect(queue).toHaveLength(0);
    });
  });
});
