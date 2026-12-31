/**
 * WaveDispatchService — Unit Tests
 *
 * Covers:
 *   - Lifecycle: recovery on boot, timer cleanup on destroy
 *   - Event handling: CREATED, STATUS_CHANGED (terminal, re-arm)
 *   - Timer schedule: Wave 2 / Wave 3 / SLA offsets
 *   - Catch-up recovery by incident age
 *   - Wave execution: eligibility, dedup, emission
 *   - Enriched logging: responder briefs lookup, fallback behaviour
 */

import {
  describe,
  test,
  expect,
  beforeEach,
  afterEach,
  jest,
} from '@jest/globals';
import { Logger } from '@nestjs/common';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import { WaveDispatchService } from './wave-dispatch.service';
import type { IncidentRepository } from '../incidents/incidents.repository';
import type { RedisService } from '../redis/redis.service';
import type { IncidentEntity } from '../incidents/interfaces/incident-entity.interface';
import type { IncidentCreatedEvent } from '../incidents/events/incident-events';
import type { IncidentResponderBrief } from '../incidents/interfaces/incident-participants.interface';
import { IncidentStatus } from '../incidents/enums/incident-status.enum';
import { IncidentSeverity } from '../incidents/enums/incident-severity.enum';
import { ThreatCategory } from '../incidents/enums/threat-category.enum';
import { ThreatLevel } from '../incidents/enums/threat-level.enum';
import { TriggerSource } from '../incidents/enums/trigger-source.enum';
import { ThreatType } from '../incidents/enums/threat-type.enum';
import { IncidentOutcome } from '../incidents/enums/incident-outcome.enum';

/* =====================================================================
 * TYPES & FIXTURES
 * ===================================================================== */

type WaveDispatchInternals = {
  activeTimers: Map<string, NodeJS.Timeout[]>;
  recoverIncident: (incident: IncidentEntity) => void;
  armTimers: (event: IncidentCreatedEvent) => void;
  checkAndFireNextWave: (
    event: IncidentCreatedEvent,
    waveNumber: number,
    radiusMeters: number,
  ) => Promise<void>;
  issueWave: (
    event: IncidentCreatedEvent,
    waveNumber: number,
    radiusMeters: number,
  ) => Promise<void>;
  triggerSlaEscalation: (event: IncidentCreatedEvent) => Promise<void>;
  loadResponderBriefs: (
    ids: string[],
  ) => Promise<Map<string, IncidentResponderBrief>>;
  describeResponders: (
    responders: { user_id: string; distance_meters: number }[],
    briefs: Map<string, IncidentResponderBrief>,
  ) => string;
};

const internals = (service: WaveDispatchService): WaveDispatchInternals =>
  service as unknown as WaveDispatchInternals;

const INCIDENT_ID = 'incident-123';
const DRIVER_ID = 'driver-123';
const RESPONDER_1_ID = '44444444-4444-4444-8444-444444444444';
const RESPONDER_2_ID = '55555555-5555-4555-8555-555555555555';
const RESPONDER_3_ID = '66666666-6666-4666-8666-666666666666';

const makeBrief = (
  userId: string,
  firstName: string,
  lastName: string,
  agency = 'police',
  overrides: Partial<IncidentResponderBrief> = {},
): IncidentResponderBrief => ({
  user_id: userId,
  f_name: firstName,
  l_name: lastName,
  avatar_url: null,
  agency,
  call_sign: null,
  rank: 'none',
  unit: null,
  is_lead: false,
  current_location: null,
  current_distance_meters: null,
  ...overrides,
});

const makeRichIncident = (
  overrides: Partial<IncidentEntity> = {},
): IncidentEntity => ({
  id: INCIDENT_ID,
  driver_id: DRIVER_ID,
  device_id: null,
  location: { latitude: 14.6, longitude: 121.0 },
  trigger_source: TriggerSource.MANUAL_SOS,
  confidence_level: null,
  evidence: [],
  threat_category: ThreatCategory.ASSIST,
  threat_level: ThreatLevel.CLEAR,
  threat_type: ThreatType.OTHER,
  severity: IncidentSeverity.MINOR,
  status: IncidentStatus.DISPATCHING,
  outcome: IncidentOutcome.UNRESOLVED,
  claimed_by_id: null,
  claimed_at: null,
  dispatched_at: new Date(),
  on_scene_at: null,
  escalated_at: null,
  resolved_at: null,
  cancelled_at: null,
  resolved_by_id: null,
  verified_by_id: null,
  verified_at: null,
  verification_notes: null,
  created_at: new Date(),
  updated_at: new Date(),
  driver: null,
  responder: null,
  // FIX: IncidentEntity requires `claimants` (multi-claim, 023).
  claimants: [],
  peers: [],
  ...overrides,
});

const makeRichEvent = (
  overrides: Partial<IncidentCreatedEvent> = {},
): IncidentCreatedEvent => {
  const incident = makeRichIncident();
  return {
    incidentId: incident.id,
    driverId: incident.driver_id,
    claimedById: incident.claimed_by_id,
    // FIX: IncidentBasePayload requires `claimants`.
    claimants: incident.claimants ?? [],
    updatedAt: incident.updated_at.toISOString(),
    status: incident.status,
    location: incident.location,
    created_at: incident.created_at,
    claimed_at: incident.claimed_at,
    on_scene_at: incident.on_scene_at,
    driver: incident.driver ?? null,
    responder: incident.responder ?? null,
    peers: incident.peers ?? [],
    triggerSource: incident.trigger_source,
    threatType: incident.threat_type,
    threatCategory: incident.threat_category,
    severity: incident.severity,
    ...overrides,
  };
};

const nearbyResponder = (userId: string, distance: number) => ({
  user_id: userId,
  distance_meters: distance,
  location: {
    latitude: 14.6,
    longitude: 121.0,
    accuracy_meters: null,
    updated_at: Date.now(),
  },
});

/* =====================================================================
 * TEST SUITE
 * ===================================================================== */

describe('WaveDispatchService', () => {
  let service: WaveDispatchService;
  let repo: {
    findDispatchingIncidents: jest.MockedFunction<
      IncidentRepository['findDispatchingIncidents']
    >;
    findIncidentById: jest.MockedFunction<
      IncidentRepository['findIncidentById']
    >;
    isIncidentUnclaimed: jest.MockedFunction<
      IncidentRepository['isIncidentUnclaimed']
    >;
    filterOnDutyResponders: jest.MockedFunction<
      IncidentRepository['filterOnDutyResponders']
    >;
    createDispatchWave: jest.MockedFunction<
      IncidentRepository['createDispatchWave']
    >;
    createWaveAssignments: jest.MockedFunction<
      IncidentRepository['createWaveAssignments']
    >;
    getResponderBriefs: jest.MockedFunction<
      IncidentRepository['getResponderBriefs']
    >;
  };
  let redis: {
    findNearby: jest.MockedFunction<RedisService['findNearby']>;
  };
  let events: {
    emit: jest.MockedFunction<EventEmitter2['emit']>;
  };
  let loggerErrorSpy: jest.SpiedFunction<Logger['error']>;
  let loggerWarnSpy: jest.SpiedFunction<Logger['warn']>;
  let loggerLogSpy: jest.SpiedFunction<Logger['log']>;
  let loggerDebugSpy: jest.SpiedFunction<Logger['debug']>;

  beforeEach(() => {
    loggerLogSpy = jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation(() => undefined);
    loggerWarnSpy = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    loggerErrorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    loggerDebugSpy = jest
      .spyOn(Logger.prototype, 'debug')
      .mockImplementation(() => undefined);

    jest
      .spyOn(Date, 'now')
      .mockReturnValue(new Date('2026-12-12T10:00:00Z').getTime());

    repo = {
      findDispatchingIncidents: jest.fn(),
      findIncidentById: jest.fn(),
      isIncidentUnclaimed: jest.fn(),
      filterOnDutyResponders: jest.fn(),
      createDispatchWave: jest.fn(),
      createWaveAssignments: jest.fn(),
      getResponderBriefs: jest.fn(),
    };

    repo.findDispatchingIncidents.mockResolvedValue([]);
    repo.findIncidentById.mockResolvedValue(null);
    repo.isIncidentUnclaimed.mockResolvedValue(true);
    repo.filterOnDutyResponders.mockResolvedValue([RESPONDER_1_ID]);
    repo.createDispatchWave.mockResolvedValue('wave-id-1');
    repo.createWaveAssignments.mockResolvedValue([RESPONDER_1_ID]);
    // Default: briefs loaded for both seeded responders.
    repo.getResponderBriefs.mockResolvedValue(
      new Map([
        [
          RESPONDER_1_ID,
          makeBrief(RESPONDER_1_ID, 'Alice', 'Responder', 'police', {
            rank: 'PCPT',
            call_sign: 'PCPT-1',
          }),
        ],
        [
          RESPONDER_2_ID,
          makeBrief(RESPONDER_2_ID, 'Bob', 'Responder', 'barangay_tanod'),
        ],
      ]),
    );

    redis = { findNearby: jest.fn() };
    redis.findNearby.mockResolvedValue([nearbyResponder(RESPONDER_1_ID, 1500)]);

    events = { emit: jest.fn() };

    service = new WaveDispatchService(
      repo as unknown as IncidentRepository,
      redis as unknown as RedisService,
      events as unknown as EventEmitter2,
    );
  });

  afterEach(() => {
    service.onModuleDestroy();
    jest.restoreAllMocks();
    jest.clearAllMocks();
    jest.clearAllTimers();
  });

  // =====================================================================
  // LIFECYCLE
  // =====================================================================

  describe('onModuleInit', () => {
    test('does nothing when there are no orphaned incidents', async () => {
      await service.onModuleInit();
      expect(repo.findDispatchingIncidents).toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    test('recovers orphaned incidents', async () => {
      const orphan = makeRichIncident({
        created_at: new Date(Date.now() - 5000),
      });
      repo.findDispatchingIncidents.mockResolvedValue([orphan]);

      const recoverSpy = jest.spyOn(internals(service), 'recoverIncident');

      await service.onModuleInit();

      expect(recoverSpy).toHaveBeenCalledWith(orphan);
    });

    test('logs error but does not throw if recovery fails', async () => {
      repo.findDispatchingIncidents.mockRejectedValue(new Error('DB down'));

      await expect(service.onModuleInit()).resolves.toBeUndefined();
      expect(loggerErrorSpy).toHaveBeenCalled();
    });
  });

  describe('onModuleDestroy', () => {
    test('clears all active timers', async () => {
      const orphan = makeRichIncident({
        created_at: new Date(Date.now() - 5000),
      });
      repo.findDispatchingIncidents.mockResolvedValue([orphan]);
      await service.onModuleInit();

      expect(internals(service).activeTimers.size).toBe(1);
      service.onModuleDestroy();
      expect(internals(service).activeTimers.size).toBe(0);
    });
  });

  // =====================================================================
  // INCIDENT CREATED HANDLING
  // =====================================================================

  describe('handleIncidentCreated', () => {
    test('issues Wave 1 immediately and arms future timers', async () => {
      const event = makeRichEvent();
      const issueWaveSpy = jest
        .spyOn(internals(service), 'issueWave')
        .mockResolvedValue(undefined);
      const armTimersSpy = jest.spyOn(internals(service), 'armTimers');

      await service.handleIncidentCreated(event);

      expect(issueWaveSpy).toHaveBeenCalledWith(event, 1, 1000);
      expect(armTimersSpy).toHaveBeenCalledWith(event);
    });
  });

  // =====================================================================
  // TIMER ARMING & RECOVERY
  // =====================================================================

  describe('armTimers & recoverIncident catch-up', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    test('armTimers schedules Wave 2, Wave 3, and SLA at correct offsets', () => {
      const event = makeRichEvent();
      const checkWaveSpy = jest
        .spyOn(internals(service), 'checkAndFireNextWave')
        .mockResolvedValue(undefined);
      const slaSpy = jest
        .spyOn(internals(service), 'triggerSlaEscalation')
        .mockResolvedValue(undefined);

      internals(service).armTimers(event);

      jest.advanceTimersByTime(19900);
      expect(checkWaveSpy).not.toHaveBeenCalled();

      jest.advanceTimersByTime(100);
      expect(checkWaveSpy).toHaveBeenCalledWith(event, 2, 4000);

      jest.advanceTimersByTime(20000);
      expect(checkWaveSpy).toHaveBeenCalledWith(event, 3, 10000);

      jest.advanceTimersByTime(20000);
      expect(slaSpy).toHaveBeenCalledWith(event);
    });

    describe('recoverIncident catch-up logic', () => {
      test('schedules all future waves if incident is 5s old', () => {
        const incident = makeRichIncident({
          created_at: new Date(Date.now() - 5000),
        });
        const checkWaveSpy = jest
          .spyOn(internals(service), 'checkAndFireNextWave')
          .mockResolvedValue(undefined);

        internals(service).recoverIncident(incident);

        expect(checkWaveSpy).not.toHaveBeenCalled();

        jest.advanceTimersByTime(15000);
        expect(checkWaveSpy).toHaveBeenCalledWith(expect.anything(), 2, 4000);
      });

      test('fires Wave 2 immediately + schedules Wave 3, if 25s old', () => {
        const incident = makeRichIncident({
          created_at: new Date(Date.now() - 25000),
        });
        const checkWaveSpy = jest
          .spyOn(internals(service), 'checkAndFireNextWave')
          .mockResolvedValue(undefined);

        internals(service).recoverIncident(incident);

        expect(checkWaveSpy).toHaveBeenCalledWith(expect.anything(), 2, 4000);

        jest.advanceTimersByTime(15000);
        expect(checkWaveSpy).toHaveBeenCalledWith(expect.anything(), 3, 10000);
      });

      test('fires SLA immediately if incident is 65s old', () => {
        const incident = makeRichIncident({
          created_at: new Date(Date.now() - 65000),
        });
        const slaSpy = jest
          .spyOn(internals(service), 'triggerSlaEscalation')
          .mockResolvedValue(undefined);

        internals(service).recoverIncident(incident);

        expect(slaSpy).toHaveBeenCalled();
      });
    });
  });

  // =====================================================================
  // STATUS CHANGES
  // =====================================================================

  describe('handleStatusChanged', () => {
    beforeEach(() => {
      internals(service).activeTimers.set(INCIDENT_ID, [
        setTimeout(() => {}, 1000),
      ]);
    });

    test.each(['CLAIMED', 'RESOLVED', 'CANCELLED', 'ESCALATED'])(
      'clears timers when status becomes %s',
      async (status) => {
        await service.handleStatusChanged({ incidentId: INCIDENT_ID, status });
        expect(internals(service).activeTimers.has(INCIDENT_ID)).toBe(false);
      },
    );

    test('re-arms timers when status returns to DISPATCHING and no timers exist', async () => {
      internals(service).activeTimers.clear();
      const incident = makeRichIncident();
      repo.findIncidentById.mockResolvedValue(incident);
      const recoverSpy = jest.spyOn(internals(service), 'recoverIncident');

      await service.handleStatusChanged({
        incidentId: INCIDENT_ID,
        status: 'DISPATCHING',
      });

      expect(recoverSpy).toHaveBeenCalledWith(incident);
    });

    test('ignores DISPATCHING if timers already exist', async () => {
      await service.handleStatusChanged({
        incidentId: INCIDENT_ID,
        status: 'DISPATCHING',
      });
      expect(repo.findIncidentById).not.toHaveBeenCalled();
    });

    test('ignores unrelated statuses', async () => {
      await service.handleStatusChanged({
        incidentId: INCIDENT_ID,
        status: 'ON_SCENE',
      });
      expect(internals(service).activeTimers.has(INCIDENT_ID)).toBe(true);
    });
  });

  // =====================================================================
  // WAVE EXECUTION
  // =====================================================================

  describe('checkAndFireNextWave', () => {
    test('aborts if the incident is no longer unclaimed', async () => {
      repo.isIncidentUnclaimed.mockResolvedValue(false);

      await internals(service).checkAndFireNextWave(makeRichEvent(), 2, 4000);

      expect(redis.findNearby).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    test('aborts if no responders are nearby', async () => {
      redis.findNearby.mockResolvedValue([]);

      await internals(service).checkAndFireNextWave(makeRichEvent(), 2, 4000);

      expect(events.emit).not.toHaveBeenCalled();
    });

    test('aborts if nearby responders are off-duty', async () => {
      repo.filterOnDutyResponders.mockResolvedValue([]);

      await internals(service).checkAndFireNextWave(makeRichEvent(), 2, 4000);

      expect(events.emit).not.toHaveBeenCalled();
    });
  });

  describe('issueWave — emissions', () => {
    test('issues a wave, filters duplicates, and emits the narrow payload', async () => {
      const event = makeRichEvent();
      redis.findNearby.mockResolvedValue([
        nearbyResponder(RESPONDER_1_ID, 1000),
        nearbyResponder(RESPONDER_2_ID, 2000),
      ]);
      repo.filterOnDutyResponders.mockResolvedValue([
        RESPONDER_1_ID,
        RESPONDER_2_ID,
      ]);
      // Only R1 is newly inserted — R2 was already offered in Wave 1.
      repo.createWaveAssignments.mockResolvedValue([RESPONDER_1_ID]);

      await internals(service).issueWave(event, 2, 4000);

      expect(repo.createDispatchWave).toHaveBeenCalledWith(INCIDENT_ID, 4000);
      expect(events.emit).toHaveBeenCalledWith('wave.issued', {
        incidentId: INCIDENT_ID,
        waveId: 'wave-id-1',
        waveNumber: 2,
        responders: [{ user_id: RESPONDER_1_ID, distance_meters: 1000 }],
      });
      expect(events.emit).toHaveBeenCalledWith(
        'notification.created',
        expect.objectContaining({
          userId: RESPONDER_1_ID,
          title: 'New Emergency Assignment',
          body: expect.stringContaining('1000m away'),
        }),
      );
    });

    test('skips emission when every verified responder is already offered', async () => {
      const event = makeRichEvent();
      redis.findNearby.mockResolvedValue([
        nearbyResponder(RESPONDER_1_ID, 1000),
      ]);
      repo.createWaveAssignments.mockResolvedValue([]);

      await internals(service).issueWave(event, 2, 4000);

      expect(events.emit).not.toHaveBeenCalledWith(
        'wave.issued',
        expect.anything(),
      );
    });
  });

  // =====================================================================
  // ENRICHED LOGGING
  // =====================================================================

  describe('issueWave — enriched logging', () => {
    test('loads responder briefs exactly once for the verified responders', async () => {
      const event = makeRichEvent();
      redis.findNearby.mockResolvedValue([
        nearbyResponder(RESPONDER_1_ID, 1000),
        nearbyResponder(RESPONDER_2_ID, 2000),
        nearbyResponder(RESPONDER_3_ID, 3000),
      ]);
      repo.filterOnDutyResponders.mockResolvedValue([
        RESPONDER_1_ID,
        RESPONDER_2_ID,
      ]);
      repo.createWaveAssignments.mockResolvedValue([
        RESPONDER_1_ID,
        RESPONDER_2_ID,
      ]);

      await internals(service).issueWave(event, 1, 1000);

      // Batched — one query with the *verified* (on-duty) IDs only.
      expect(repo.getResponderBriefs).toHaveBeenCalledTimes(1);
      expect(repo.getResponderBriefs).toHaveBeenCalledWith([
        RESPONDER_1_ID,
        RESPONDER_2_ID,
      ]);
      // RESPONDER_3 was off-duty and never entered the brief lookup.
      const calledWith = repo.getResponderBriefs.mock.calls[0][0];
      expect(calledWith).not.toContain(RESPONDER_3_ID);
    });

    test('does not call getResponderBriefs when there are no verified responders', async () => {
      const event = makeRichEvent();
      redis.findNearby.mockResolvedValue([
        nearbyResponder(RESPONDER_1_ID, 1000),
      ]);
      repo.filterOnDutyResponders.mockResolvedValue([]); // none on duty

      await internals(service).issueWave(event, 1, 1000);

      expect(repo.getResponderBriefs).not.toHaveBeenCalled();
    });

    test('logs the offered responders by name', async () => {
      const event = makeRichEvent();
      redis.findNearby.mockResolvedValue([
        nearbyResponder(RESPONDER_1_ID, 850),
      ]);
      repo.createWaveAssignments.mockResolvedValue([RESPONDER_1_ID]);

      await internals(service).issueWave(event, 1, 1000);

      // Find the offer log line
      const offerLog = loggerLogSpy.mock.calls
        .map((args) => String(args[0]))
        .find((msg) => msg.includes('offered to'));

      expect(offerLog).toBeDefined();
      expect(offerLog).toContain('Alice Responder');
      expect(offerLog).toContain('PCPT-1'); // rank
      expect(offerLog).toContain('police');
      expect(offerLog).toContain('850m');
    });

    test('logs both offered and skipped responders when a wave has both', async () => {
      const event = makeRichEvent();
      redis.findNearby.mockResolvedValue([
        nearbyResponder(RESPONDER_1_ID, 850),
        nearbyResponder(RESPONDER_2_ID, 920),
      ]);
      repo.filterOnDutyResponders.mockResolvedValue([
        RESPONDER_1_ID,
        RESPONDER_2_ID,
      ]);
      // R2 was already offered in an earlier wave.
      repo.createWaveAssignments.mockResolvedValue([RESPONDER_1_ID]);

      await internals(service).issueWave(event, 2, 4000);

      const allDebug = loggerDebugSpy.mock.calls
        .map((args) => String(args[0]))
        .join(' | ');
      expect(allDebug).toContain('skipped');
      expect(allDebug).toContain('Bob Responder');
      expect(allDebug).toContain('barangay_tanod');
    });

    test('falls back to bare user_ids when brief lookup returns empty', async () => {
      const event = makeRichEvent();
      repo.getResponderBriefs.mockResolvedValue(new Map());

      await internals(service).issueWave(event, 1, 1000);

      const offerLog = loggerLogSpy.mock.calls
        .map((args) => String(args[0]))
        .find((msg) => msg.includes('offered to'));

      expect(offerLog).toBeDefined();
      expect(offerLog).toContain(RESPONDER_1_ID);
      // No name — falls back cleanly.
      expect(offerLog).not.toContain('Alice Responder');
    });

    test('a brief-lookup failure does not abort the wave', async () => {
      const event = makeRichEvent();
      repo.getResponderBriefs.mockRejectedValue(
        new Error('r_profile vanished'),
      );

      // Should not throw.
      await expect(
        internals(service).issueWave(event, 1, 1000),
      ).resolves.toBeUndefined();

      // Warning logged about the failed lookup, but the wave itself still ran.
      expect(loggerWarnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Could not load responder briefs'),
      );
      expect(events.emit).toHaveBeenCalledWith(
        'wave.issued',
        expect.anything(),
      );
    });
  });

  // =====================================================================
  // LOG HELPERS
  // =====================================================================

  describe('describeResponders', () => {
    const r1 = nearbyResponder(RESPONDER_1_ID, 850);
    const r2 = nearbyResponder(RESPONDER_2_ID, 920);

    test('renders rank, name, agency, call sign, and distance', () => {
      const briefs = new Map<string, IncidentResponderBrief>([
        [
          RESPONDER_1_ID,
          makeBrief(RESPONDER_1_ID, 'Alice', 'Responder', 'police', {
            rank: 'PCPT',
            call_sign: 'PCPT-1',
          }),
        ],
      ]);

      const out = internals(service).describeResponders([r1], briefs);
      expect(out).toBe('PCPT Alice Responder [police/PCPT-1] @ 850m');
    });

    test('omits rank when rank is "none"', () => {
      const briefs = new Map<string, IncidentResponderBrief>([
        [RESPONDER_1_ID, makeBrief(RESPONDER_1_ID, 'Alice', 'Responder')],
      ]);
      const out = internals(service).describeResponders([r1], briefs);
      expect(out).toBe('Alice Responder [police] @ 850m');
    });

    test('omits call sign when null', () => {
      const briefs = new Map<string, IncidentResponderBrief>([
        [
          RESPONDER_2_ID,
          makeBrief(RESPONDER_2_ID, 'Bob', 'Responder', 'barangay_tanod'),
        ],
      ]);
      const out = internals(service).describeResponders([r2], briefs);
      expect(out).toBe('Bob Responder [barangay_tanod] @ 920m');
    });

    test('joins multiple responders with a semicolon', () => {
      const briefs = new Map<string, IncidentResponderBrief>([
        [
          RESPONDER_1_ID,
          makeBrief(RESPONDER_1_ID, 'Alice', 'Responder', 'police', {
            rank: 'PCPT',
            call_sign: 'PCPT-1',
          }),
        ],
        [
          RESPONDER_2_ID,
          makeBrief(RESPONDER_2_ID, 'Bob', 'Responder', 'barangay_tanod'),
        ],
      ]);
      const out = internals(service).describeResponders([r1, r2], briefs);
      expect(out).toBe(
        'PCPT Alice Responder [police/PCPT-1] @ 850m; Bob Responder [barangay_tanod] @ 920m',
      );
    });

    test('falls back to user_id when brief is missing', () => {
      const out = internals(service).describeResponders(
        [r1],
        new Map(), // no briefs
      );
      expect(out).toBe(`${RESPONDER_1_ID} @ 850m`);
    });

    test('rounds distance to integer meters', () => {
      const briefs = new Map<string, IncidentResponderBrief>([
        [RESPONDER_1_ID, makeBrief(RESPONDER_1_ID, 'Alice', 'Responder')],
      ]);
      const out = internals(service).describeResponders(
        [nearbyResponder(RESPONDER_1_ID, 850.6)],
        briefs,
      );
      expect(out).toContain('@ 851m');
    });
  });

  // =====================================================================
  // SLA ESCALATION
  // =====================================================================

  describe('triggerSlaEscalation', () => {
    test('emits SLA timeout if still unclaimed', async () => {
      repo.isIncidentUnclaimed.mockResolvedValue(true);
      await internals(service).triggerSlaEscalation(makeRichEvent());

      expect(events.emit).toHaveBeenCalledWith('incident.sla_timeout', {
        incidentId: INCIDENT_ID,
      });
    });

    test('does not emit if claimed before SLA fires', async () => {
      repo.isIncidentUnclaimed.mockResolvedValue(false);
      await internals(service).triggerSlaEscalation(makeRichEvent());

      expect(events.emit).not.toHaveBeenCalled();
    });

    test('swallows errors on isIncidentUnclaimed failure', async () => {
      repo.isIncidentUnclaimed.mockRejectedValue(new Error('DB down'));

      await expect(
        internals(service).triggerSlaEscalation(makeRichEvent()),
      ).resolves.toBeUndefined();
      expect(loggerErrorSpy).toHaveBeenCalled();
    });
  });
});
