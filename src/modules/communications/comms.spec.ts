/**
 * Incidents Module Unit Tests
 *
 * Covers:
 * - SlaSweeperService: orphaned + stalled-claim escalation
 * - PeerDispatchService: eligibility gate, spatial search, verification, persistence
 * - TrackingService: snapshot computation, claimant map, GPS ping handling
 * - IncidentGateway: room routing, auth middleware, connection handling, rich payloads
 * - IncidentReportController: actor building and service delegation
 * - IncidentService: recordPeerResponse (commitment gate)
 */

import {
  describe,
  test,
  expect,
  beforeEach,
  afterEach,
  jest,
} from '@jest/globals';
import { ConflictException, Logger } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import type { ConfigService } from '@nestjs/config';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import type { Socket, Namespace } from 'socket.io';

import { Role } from '../../common/enums/role-enum';
import { SlaSweeperService } from '../incidents/sla-sweeper.service';
import { PeerDispatchService } from '../incidents/peer-dispatch.service';
import { TrackingService } from '../incidents/incident-tracking.service';
import { IncidentGateway } from '../incidents/incidents.gateway';
import { IncidentService } from '../incidents/incidents.service';
import { IncidentReportController } from '../incidents/incidents-report.controller';
import { EscalationReason } from '../incidents/enums/escalation-reason.enum';
import { IncidentStatus } from '../incidents/enums/incident-status.enum';
import { IncidentSeverity } from '../incidents/enums/incident-severity.enum';
import { ThreatCategory } from '../incidents/enums/threat-category.enum';
import { ThreatLevel } from '../incidents/enums/threat-level.enum';
import { ThreatType } from '../incidents/enums/threat-type.enum';
import { PeerResponseStatus } from '../incidents/enums/peer-response-status.enum';
import { TriggerSource } from '../incidents/enums/trigger-source.enum';
import {
  IncidentEvents,
  ReportEvents,
  Rooms,
} from '../incidents/events/incident-events';
import type {
  IncidentCreatedEvent,
  IncidentEscalatedEvent,
  IncidentPeerStandDownEvent,
  IncidentStatusChangedEvent,
  ReportStatusChangedEvent,
} from '../incidents/events/incident-events';
import { IncidentEntity } from '../incidents/interfaces/incident-entity.interface';
import { isPeerHelpEligible } from '../incidents/utils/peer-help-policy.util';
import { queryRows } from '../../common/utils/cursor-pagination-helper.util';
import type { CreateIncidentReportDto } from '../incidents/dto/create-incident-report.dto';
import type { UpdateReportDraftDto } from '../incidents/dto/report-draft.dto';
import type { SubmitIncidentReportDto } from '../incidents/dto/submit-incident-report.dto';
import type { ListIncidentReportsQueryDto } from '../incidents/dto/list-incident-report-query.dto';
import type { IncidentReportSummaryQueryDto } from '../incidents/dto/incident-report-summary.dto';
import type { NearbyUser } from '../redis/redis.service';

/* =====================================================================
 * MODULE MOCKS (hoisted above the imports at runtime)
 * ===================================================================== */

jest.mock('../incidents/utils/peer-help-policy.util', () => ({
  ...jest.requireActual<object>('../incidents/utils/peer-help-policy.util'),
  isPeerHelpEligible: jest.fn(),
}));

jest.mock('../../common/utils/cursor-pagination-helper.util', () => ({
  ...jest.requireActual<object>(
    '../../common/utils/cursor-pagination-helper.util',
  ),
  queryRows: jest.fn(),
}));

/* =====================================================================
 * SHARED TYPES & HELPERS
 * ===================================================================== */

type AsyncFn = (...args: any[]) => Promise<any>;
type AsyncMock = jest.Mock<AsyncFn>;

const eligibleMock = isPeerHelpEligible as unknown as jest.Mock<
  (...args: any[]) => boolean
>;
const queryRowsMock = queryRows as unknown as AsyncMock;

/** Waits for all pending promise callbacks (mocks resolve immediately). */
const flush = (): Promise<void> =>
  new Promise<void>((resolve) => setImmediate(resolve));

const INCIDENT_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const DRIVER_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const RESPONDER_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const CC_ID = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
const REPORT_ID = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';

/**
 * Creates a fully-typed, rich IncidentCreatedEvent for testing.
 * Prevents having to manually type all fields in every test case.
 */
const makeRichEvent = (
  overrides: Partial<IncidentCreatedEvent> = {},
): IncidentCreatedEvent => ({
  incidentId: INCIDENT_ID,
  driverId: DRIVER_ID,
  claimedById: null,
  updatedAt: new Date().toISOString(),
  status: IncidentStatus.DISPATCHING,
  location: { latitude: 14.6, longitude: 121.0 },
  created_at: new Date(),
  claimed_at: null,
  on_scene_at: null,
  driver: null,
  responder: null,
  peers: [],
  triggerSource: TriggerSource.MANUAL_SOS,
  threatType: ThreatType.OTHER,
  threatCategory: ThreatCategory.ASSIST,
  severity: IncidentSeverity.MINOR,
  ...overrides,
});

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
});

/* =====================================================================
 * SLA SWEEPER
 * ===================================================================== */

describe('SlaSweeperService', () => {
  let repo: {
    findOrphanedIncidents: AsyncMock;
    findStalledClaims: AsyncMock;
    findFirstCommandCenterId: AsyncMock;
  };
  let incidentService: { escalateIncident: AsyncMock };
  let sweeper: SlaSweeperService;

  beforeEach(() => {
    repo = {
      findOrphanedIncidents: jest.fn<AsyncFn>().mockResolvedValue([]),
      findStalledClaims: jest.fn<AsyncFn>().mockResolvedValue([]),
      findFirstCommandCenterId: jest.fn<AsyncFn>().mockResolvedValue(CC_ID),
    };
    incidentService = {
      escalateIncident: jest.fn<AsyncFn>().mockResolvedValue(undefined),
    };
    sweeper = new SlaSweeperService(
      repo as unknown as ConstructorParameters<typeof SlaSweeperService>[0],
      incidentService as unknown as ConstructorParameters<
        typeof SlaSweeperService
      >[1],
    );
  });

  test('uses 90s for orphaned and 600s for stalled claims', async () => {
    await sweeper.handleCron();

    expect(repo.findOrphanedIncidents).toHaveBeenCalledWith(90);
    expect(repo.findStalledClaims).toHaveBeenCalledWith(600);
  });

  test('does nothing when nothing is orphaned or stalled', async () => {
    await sweeper.handleCron();

    expect(repo.findFirstCommandCenterId).not.toHaveBeenCalled();
    expect(incidentService.escalateIncident).not.toHaveBeenCalled();
  });

  test('escalates orphaned incidents with SLA_TIMEOUT', async () => {
    repo.findOrphanedIncidents.mockResolvedValue(['inc-1', 'inc-2']);

    await sweeper.handleCron();

    expect(incidentService.escalateIncident).toHaveBeenCalledTimes(2);
    expect(incidentService.escalateIncident).toHaveBeenCalledWith(
      'inc-1',
      CC_ID,
      EscalationReason.SLA_TIMEOUT,
      null,
      expect.stringContaining('Server Restart Recovery'),
    );
    expect(incidentService.escalateIncident).toHaveBeenCalledWith(
      'inc-2',
      CC_ID,
      EscalationReason.SLA_TIMEOUT,
      null,
      expect.stringContaining('Server Restart Recovery'),
    );
  });

  test('escalates stalled claims with their own note', async () => {
    repo.findStalledClaims.mockResolvedValue(['inc-3']);

    await sweeper.handleCron();

    expect(incidentService.escalateIncident).toHaveBeenCalledTimes(1);
    expect(incidentService.escalateIncident).toHaveBeenCalledWith(
      'inc-3',
      CC_ID,
      EscalationReason.SLA_TIMEOUT,
      null,
      expect.stringContaining('did not reach scene'),
    );
  });

  test('skips escalation when no command center exists', async () => {
    repo.findOrphanedIncidents.mockResolvedValue(['inc-1']);
    repo.findStalledClaims.mockResolvedValue(['inc-2']);
    repo.findFirstCommandCenterId.mockResolvedValue(null);

    await sweeper.handleCron();

    expect(incidentService.escalateIncident).not.toHaveBeenCalled();
  });

  test('keeps escalating the rest when one escalation fails', async () => {
    repo.findOrphanedIncidents.mockResolvedValue(['bad', 'good']);
    incidentService.escalateIncident
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce(undefined);

    await expect(sweeper.handleCron()).resolves.toBeUndefined();

    expect(incidentService.escalateIncident).toHaveBeenCalledTimes(2);
    expect(incidentService.escalateIncident).toHaveBeenLastCalledWith(
      'good',
      CC_ID,
      EscalationReason.SLA_TIMEOUT,
      null,
      expect.any(String),
    );
  });

  test('a failing orphan query does not stop the stalled sweep', async () => {
    repo.findOrphanedIncidents.mockRejectedValue(new Error('db down'));
    repo.findStalledClaims.mockResolvedValue(['inc-9']);

    await expect(sweeper.handleCron()).resolves.toBeUndefined();

    expect(incidentService.escalateIncident).toHaveBeenCalledWith(
      'inc-9',
      CC_ID,
      EscalationReason.SLA_TIMEOUT,
      null,
      expect.any(String),
    );
  });
});

/* =====================================================================
 * PEER DISPATCH
 * ===================================================================== */

describe('PeerDispatchService', () => {
  const location = { latitude: 14.6, longitude: 121.0 };

  const event = makeRichEvent({
    threatType: ThreatType.OTHER,
    threatCategory: ThreatCategory.ASSIST,
    severity: undefined,
    location,
  });

  const nearby = [
    { user_id: 'drv-1', distance_meters: 100 },
    { user_id: 'drv-2', distance_meters: 900 },
    { user_id: 'drv-3', distance_meters: 2500 },
  ];

  let redis: { findNearby: AsyncMock };
  let db: { query: AsyncMock };
  let repo: { filterOnDutyDrivers: AsyncMock };
  let events: { emit: jest.Mock };
  let service: PeerDispatchService;

  beforeEach(() => {
    redis = { findNearby: jest.fn<AsyncFn>().mockResolvedValue(nearby) };
    db = { query: jest.fn<AsyncFn>().mockResolvedValue({ rows: [] }) };
    repo = {
      filterOnDutyDrivers: jest
        .fn<AsyncFn>()
        .mockResolvedValue(['drv-1', 'drv-3']),
    };
    events = { emit: jest.fn() };
    eligibleMock.mockReturnValue(true);

    service = new PeerDispatchService(
      redis as unknown as ConstructorParameters<typeof PeerDispatchService>[0],
      db as unknown as ConstructorParameters<typeof PeerDispatchService>[1],
      repo as unknown as ConstructorParameters<typeof PeerDispatchService>[2],
      events as unknown as EventEmitter2,
    );
  });

  test('skips everything when the incident is not peer-eligible', async () => {
    eligibleMock.mockReturnValue(false);

    await service.dispatchPeers(event);

    expect(redis.findNearby).not.toHaveBeenCalled();
    expect(db.query).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
  });

  test('treats ASSIST as CLEAR and a missing severity as UNKNOWN', async () => {
    await service.dispatchPeers(event);

    expect(eligibleMock).toHaveBeenCalledWith(
      expect.objectContaining({
        threat_category: ThreatCategory.ASSIST,
        severity: IncidentSeverity.UNKNOWN,
        threat_level: ThreatLevel.CLEAR,
      }),
    );
  });

  test('treats any non-ASSIST category as ACTIVE_THREAT', async () => {
    await service.dispatchPeers(
      makeRichEvent({
        ...event,
        threatCategory: 'not_assist' as unknown as ThreatCategory,
      }),
    );

    expect(eligibleMock).toHaveBeenCalledWith(
      expect.objectContaining({ threat_level: ThreatLevel.ACTIVE_THREAT }),
    );
  });

  test('searches 3 km around the incident, limited to 50 drivers', async () => {
    await service.dispatchPeers(event);

    expect(redis.findNearby).toHaveBeenCalledWith('driver', location, 3000, {
      limit: 50,
    });
  });

  test('stops when no drivers are nearby', async () => {
    redis.findNearby.mockResolvedValue([]);

    await service.dispatchPeers(event);

    expect(repo.filterOnDutyDrivers).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
  });

  test('stops when every nearby driver is off duty', async () => {
    repo.filterOnDutyDrivers.mockResolvedValue([]);

    await service.dispatchPeers(event);

    expect(db.query).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
  });

  test('persists and notifies only the on-duty drivers', async () => {
    await service.dispatchPeers(event);

    expect(repo.filterOnDutyDrivers).toHaveBeenCalledWith([
      'drv-1',
      'drv-2',
      'drv-3',
    ]);
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('incident_peer_response'),
      [INCIDENT_ID, ['drv-1', 'drv-3'], [100, 2500]],
    );

    expect(events.emit).toHaveBeenCalledWith('peer.notified', {
      incidentId: INCIDENT_ID,
      nearbyDrivers: [nearby[0], nearby[2]],
      incident: event,
    });
  });

  test('inserts with ON CONFLICT DO NOTHING so re-dispatch is safe', async () => {
    await service.dispatchPeers(event);

    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('ON CONFLICT (incident_id, peer_driver_id)'),
      expect.any(Array),
    );
  });

  test('never throws when a dependency fails', async () => {
    redis.findNearby.mockRejectedValue(new Error('redis down'));

    await expect(service.dispatchPeers(event)).resolves.toBeUndefined();
    expect(events.emit).not.toHaveBeenCalled();
  });
});

/* =====================================================================
 * TRACKING SERVICE
 * ===================================================================== */

describe('TrackingService', () => {
  type Handler = (...args: any[]) => void;

  let handlers: Record<string, Handler>;
  let subscriber: {
    on: jest.Mock<(event: string, cb: Handler) => void>;
    psubscribe: AsyncMock;
    punsubscribe: AsyncMock;
    quit: AsyncMock;
  };
  let redisRaw: {
    hset: AsyncMock;
    hdel: AsyncMock;
    hget: AsyncMock;
    duplicate: jest.Mock;
  };
  let redis: { getFresh: AsyncMock };
  let events: { emit: jest.Mock };
  let service: TrackingService;

  const claimedRow = (overrides: Record<string, unknown> = {}) => ({
    id: INCIDENT_ID,
    lng: 121.0,
    lat: 14.6,
    claimed_by_id: RESPONDER_ID,
    status: IncidentStatus.EN_ROUTE,
    f_name: 'Juan',
    l_name: 'Cruz',
    ...overrides,
  });

  /** ~111 m north of the incident (0.001° latitude). */
  const nearbyFix = () => ({
    latitude: 14.601,
    longitude: 121.0,
    updated_at: Date.now(),
  });

  beforeEach(() => {
    handlers = {};
    subscriber = {
      on: jest.fn<(event: string, cb: Handler) => void>((event, cb) => {
        handlers[event] = cb;
      }),
      psubscribe: jest.fn<AsyncFn>().mockResolvedValue(undefined),
      punsubscribe: jest.fn<AsyncFn>().mockResolvedValue(undefined),
      quit: jest.fn<AsyncFn>().mockResolvedValue(undefined),
    };
    redisRaw = {
      hset: jest.fn<AsyncFn>().mockResolvedValue(1),
      hdel: jest.fn<AsyncFn>().mockResolvedValue(1),
      hget: jest.fn<AsyncFn>().mockResolvedValue(null),
      duplicate: jest.fn(() => subscriber),
    };
    redis = { getFresh: jest.fn<AsyncFn>().mockResolvedValue(null) };
    events = { emit: jest.fn() };
    queryRowsMock.mockResolvedValue([]);

    service = new TrackingService(
      {} as unknown as ConstructorParameters<typeof TrackingService>[0],
      redis as unknown as ConstructorParameters<typeof TrackingService>[1],
      redisRaw as unknown as ConstructorParameters<typeof TrackingService>[2],
      events as unknown as EventEmitter2,
    );
  });

  describe('computeTracking', () => {
    test('returns null when the incident does not exist', async () => {
      queryRowsMock.mockResolvedValue([]);

      expect(await service.computeTracking(INCIDENT_ID)).toBeNull();
    });

    test('returns an empty snapshot when nobody has claimed it', async () => {
      queryRowsMock.mockResolvedValue([
        claimedRow({
          claimed_by_id: null,
          f_name: null,
          l_name: null,
          status: IncidentStatus.RESOLVED,
        }),
      ]);

      const result = await service.computeTracking(INCIDENT_ID);

      expect(result).toMatchObject({
        incident_id: INCIDENT_ID,
        responder_id: null,
        responder_name: null,
        distance_meters: null,
        eta_seconds: null,
        is_live: false,
      });
      expect(redis.getFresh).not.toHaveBeenCalled();
    });

    test('reports distance 0 and ETA 0 once the responder is on scene', async () => {
      queryRowsMock.mockResolvedValue([
        claimedRow({ status: IncidentStatus.ON_SCENE }),
      ]);

      const result = await service.computeTracking(INCIDENT_ID);

      expect(result).toMatchObject({
        distance_meters: 0,
        eta_seconds: 0,
        is_live: false,
        responder_name: 'Juan Cruz',
      });
      expect(redis.getFresh).not.toHaveBeenCalled();
    });

    test('returns null metrics when there is no fresh GPS fix', async () => {
      queryRowsMock.mockResolvedValue([claimedRow()]);
      redis.getFresh.mockResolvedValue(null);

      const result = await service.computeTracking(INCIDENT_ID);

      expect(redis.getFresh).toHaveBeenCalledWith(RESPONDER_ID, 90_000);
      expect(result).toMatchObject({
        responder_id: RESPONDER_ID,
        distance_meters: null,
        eta_seconds: null,
        is_live: false,
      });
    });

    test('computes a live distance and ETA from a fresh fix', async () => {
      queryRowsMock.mockResolvedValue([claimedRow()]);
      redis.getFresh.mockResolvedValue(nearbyFix());

      const result = await service.computeTracking(INCIDENT_ID);

      expect(result?.is_live).toBe(true);
      expect(result?.distance_meters).toBeGreaterThan(100);
      expect(result?.distance_meters).toBeLessThan(125);
      expect(result?.eta_seconds).toBeGreaterThan(10);
      expect(result?.eta_seconds).toBeLessThan(16);
      expect(result?.last_seen_at).toEqual(expect.any(String));
    });
  });

  describe('onStatusChanged (claimant map)', () => {
    const statusEvent = (status: IncidentStatus, claimedById: string | null) =>
      ({
        incidentId: INCIDENT_ID,
        status,
        claimedById,
      }) as unknown as IncidentStatusChangedEvent;

    test('is a no-op when there is no claimant', async () => {
      await service.onStatusChanged(statusEvent(IncidentStatus.CLAIMED, null));

      expect(redisRaw.hset).not.toHaveBeenCalled();
      expect(redisRaw.hdel).not.toHaveBeenCalled();
    });

    test.each([IncidentStatus.CLAIMED, IncidentStatus.EN_ROUTE])(
      'registers the claimant on %s',
      async (status) => {
        await service.onStatusChanged(statusEvent(status, RESPONDER_ID));

        expect(redisRaw.hset).toHaveBeenCalledWith(
          'tracking:claimant',
          RESPONDER_ID,
          INCIDENT_ID,
        );
        expect(redisRaw.hdel).not.toHaveBeenCalled();
      },
    );

    test('unregisters the claimant on any other status', async () => {
      await service.onStatusChanged(
        statusEvent(IncidentStatus.RESOLVED, RESPONDER_ID),
      );

      expect(redisRaw.hdel).toHaveBeenCalledWith(
        'tracking:claimant',
        RESPONDER_ID,
      );
      expect(redisRaw.hset).not.toHaveBeenCalled();
    });
  });

  describe('GPS ping handling', () => {
    const ping = async (responderId = RESPONDER_ID) => {
      await service.onModuleInit();
      handlers['pmessage']('gps:updates:*', `gps:updates:${responderId}`);
      await flush();
    };

    test('subscribes to gps:updates:* on a duplicated connection', async () => {
      await service.onModuleInit();

      expect(redisRaw.duplicate).toHaveBeenCalled();
      expect(subscriber.psubscribe).toHaveBeenCalledWith('gps:updates:*');
    });

    test('ignores pings from responders who are not claimants', async () => {
      redisRaw.hget.mockResolvedValue(null);

      await ping();

      expect(redisRaw.hget).toHaveBeenCalledWith(
        'tracking:claimant',
        RESPONDER_ID,
      );
      expect(queryRowsMock).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    test('emits TRACKING_UPDATED for a live claimant ping', async () => {
      redisRaw.hget.mockResolvedValue(INCIDENT_ID);
      queryRowsMock.mockResolvedValue([claimedRow()]);
      redis.getFresh.mockResolvedValue(nearbyFix());

      await ping();

      expect(events.emit).toHaveBeenCalledWith(
        IncidentEvents.TRACKING_UPDATED,
        expect.objectContaining({
          incidentId: INCIDENT_ID,
          responderId: RESPONDER_ID,
          responderName: 'Juan Cruz',
          distanceMeters: expect.any(Number),
          etaSeconds: expect.any(Number),
        }),
      );
    });

    test('self-heals a stale claimant entry without emitting', async () => {
      redisRaw.hget.mockResolvedValue(INCIDENT_ID);
      queryRowsMock.mockResolvedValue([
        claimedRow({ claimed_by_id: 'someone-else' }),
      ]);

      await ping();

      expect(redisRaw.hdel).toHaveBeenCalledWith(
        'tracking:claimant',
        RESPONDER_ID,
      );
      expect(events.emit).not.toHaveBeenCalled();
    });

    test('does not emit when the claimant has no live fix', async () => {
      redisRaw.hget.mockResolvedValue(INCIDENT_ID);
      queryRowsMock.mockResolvedValue([claimedRow()]);
      redis.getFresh.mockResolvedValue(null);

      await ping();

      expect(events.emit).not.toHaveBeenCalled();
    });

    test('survives a computeTracking failure', async () => {
      redisRaw.hget.mockResolvedValue(INCIDENT_ID);
      queryRowsMock.mockRejectedValue(new Error('db down'));

      await expect(ping()).resolves.toBeUndefined();
      expect(events.emit).not.toHaveBeenCalled();
    });
  });

  describe('onModuleDestroy', () => {
    test('unsubscribes and quits the subscriber', async () => {
      await service.onModuleInit();
      await service.onModuleDestroy();

      expect(subscriber.punsubscribe).toHaveBeenCalledWith('gps:updates:*');
      expect(subscriber.quit).toHaveBeenCalled();
    });

    test('is safe to call before init', async () => {
      await expect(service.onModuleDestroy()).resolves.toBeUndefined();
    });
  });
});

/* =====================================================================
 * INCIDENT GATEWAY
 * ===================================================================== */

describe('IncidentGateway', () => {
  interface FakeSocket {
    handshake: {
      auth: { token?: unknown };
      headers: { authorization?: string };
    };
    data: { user?: unknown };
    join: jest.Mock;
    disconnect: jest.Mock;
    once: jest.Mock;
  }
  type Middleware = (socket: FakeSocket, next: (err?: Error) => void) => void;

  const emit = jest.fn();
  const socketsJoin = jest.fn();
  let middleware!: Middleware;
  let server: {
    to: jest.Mock<(rooms: string[]) => { emit: typeof emit }>;
    in: jest.Mock<(room: string) => { socketsJoin: typeof socketsJoin }>;
    use: jest.Mock<(fn: Middleware) => void>;
  };
  let jwt: { verifyAsync: AsyncMock };
  let config: { getOrThrow: jest.Mock };
  let gateway: IncidentGateway;

  const makeSocket = (overrides: Partial<FakeSocket> = {}): FakeSocket => ({
    handshake: { auth: {}, headers: {} },
    data: {},
    join: jest.fn(),
    disconnect: jest.fn(),
    once: jest.fn(),
    ...overrides,
  });

  const runAuth = (socket: FakeSocket) =>
    new Promise<Error | undefined>((resolve) => middleware(socket, resolve));

  beforeEach(() => {
    server = {
      to: jest
        .fn<(rooms: string[]) => { emit: typeof emit }>()
        .mockReturnValue({ emit }),
      in: jest
        .fn<(room: string) => { socketsJoin: typeof socketsJoin }>()
        .mockReturnValue({ socketsJoin }),
      use: jest.fn<(fn: Middleware) => void>((fn) => {
        middleware = fn;
      }),
    };
    jwt = { verifyAsync: jest.fn<AsyncFn>() };
    config = { getOrThrow: jest.fn(() => 'test-secret') };

    gateway = new IncidentGateway(
      jwt as unknown as JwtService,
      config as unknown as ConfigService,
    );
    (gateway as unknown as { server: unknown }).server = server;
  });

  describe('event routing', () => {
    test('CREATED goes to super + the driver, and joins the driver to the incident room', () => {
      const created = makeRichEvent({
        incidentId: INCIDENT_ID,
        driverId: DRIVER_ID,
      });

      gateway.onIncidentCreated(created);

      expect(server.to).toHaveBeenCalledWith([
        Rooms.role('super'),
        Rooms.user(DRIVER_ID),
      ]);
      expect(emit).toHaveBeenCalledWith(IncidentEvents.CREATED, created);
      expect(server.in).toHaveBeenCalledWith(Rooms.user(DRIVER_ID));
      expect(socketsJoin).toHaveBeenCalledWith(Rooms.incident(INCIDENT_ID));
    });

    test('CREATED without a driver only reaches super', () => {
      gateway.onIncidentCreated(
        makeRichEvent({
          incidentId: INCIDENT_ID,
          driverId: null,
        }),
      );

      expect(server.to).toHaveBeenCalledWith([Rooms.role('super')]);
      expect(server.in).not.toHaveBeenCalled();
    });

    test('STATUS_CHANGED reaches super, the incident room, driver and claimant', () => {
      const changed = {
        incidentId: INCIDENT_ID,
        driverId: DRIVER_ID,
        claimedById: RESPONDER_ID,
      } as unknown as IncidentStatusChangedEvent;

      gateway.onStatusChanged(changed);

      expect(server.to).toHaveBeenCalledWith([
        Rooms.role('super'),
        Rooms.incident(INCIDENT_ID),
        Rooms.user(DRIVER_ID),
        Rooms.user(RESPONDER_ID),
      ]);
      expect(emit).toHaveBeenCalledWith(IncidentEvents.STATUS_CHANGED, changed);
    });

    test('duplicate rooms are collapsed before emitting', () => {
      gateway.onStatusChanged({
        incidentId: INCIDENT_ID,
        driverId: DRIVER_ID,
        claimedById: DRIVER_ID,
      } as unknown as IncidentStatusChangedEvent);

      expect(server.to).toHaveBeenCalledWith([
        Rooms.role('super'),
        Rooms.incident(INCIDENT_ID),
        Rooms.user(DRIVER_ID),
      ]);
    });

    test('ESCALATED adds the command center and joins its sockets to the incident', () => {
      const escalated = {
        incidentId: INCIDENT_ID,
        commandCenterId: CC_ID,
        driverId: null,
        claimedById: null,
      } as unknown as IncidentEscalatedEvent;

      gateway.onEscalated(escalated);

      expect(server.in).toHaveBeenCalledWith(Rooms.commandCenter(CC_ID));
      expect(socketsJoin).toHaveBeenCalledWith(Rooms.incident(INCIDENT_ID));
      expect(server.to).toHaveBeenCalledWith([
        Rooms.role('super'),
        Rooms.incident(INCIDENT_ID),
        Rooms.commandCenter(CC_ID),
      ]);
    });

    test('PEER_STAND_DOWN only reaches the peer', () => {
      const standDown = {
        incidentId: INCIDENT_ID,
        peerDriverId: DRIVER_ID,
      } as unknown as IncidentPeerStandDownEvent;

      gateway.onPeerStandDown(standDown);

      expect(server.to).toHaveBeenCalledWith([Rooms.user(DRIVER_ID)]);
      expect(emit).toHaveBeenCalledWith(
        IncidentEvents.PEER_STAND_DOWN,
        standDown,
      );
    });

    test('peer.notified sends one incident.peer_nearby per driver', () => {
      const mockIncident = makeRichEvent({ incidentId: INCIDENT_ID });

      gateway.onPeerNotified({
        incidentId: INCIDENT_ID,
        nearbyDrivers: [
          { user_id: 'drv-1', distance_meters: 120 },
          { user_id: 'drv-2', distance_meters: 800 },
        ] as NearbyUser[],
        incident: mockIncident,
      });

      expect(server.to).toHaveBeenCalledTimes(2);
      expect(server.to).toHaveBeenNthCalledWith(1, [Rooms.user('drv-1')]);

      expect(emit).toHaveBeenNthCalledWith(1, 'incident.peer_nearby', {
        ...mockIncident,
        distanceMeters: 120,
      });

      expect(server.to).toHaveBeenNthCalledWith(2, [Rooms.user('drv-2')]);
      expect(emit).toHaveBeenNthCalledWith(2, 'incident.peer_nearby', {
        ...mockIncident,
        distanceMeters: 800,
      });
    });

    test('wave.issued offers each responder with a rounded distance', () => {
      gateway.onWaveIssued({
        incidentId: INCIDENT_ID,
        waveId: 'wave-1',
        waveNumber: 2,
        responders: [{ user_id: RESPONDER_ID, distance_meters: 150.6 }],
      });

      expect(server.to).toHaveBeenCalledWith([Rooms.user(RESPONDER_ID)]);
      expect(emit).toHaveBeenCalledWith('incident.wave_offer', {
        incidentId: INCIDENT_ID,
        waveId: 'wave-1',
        waveNumber: 2,
        distanceMeters: 150.6,
        message: 'Emergency nearby (151m). Tap to view.',
      });
    });

    test('report status changes reach super, the command center and the reporter', () => {
      const changed = {
        commandCenterId: CC_ID,
        assignedReporterId: RESPONDER_ID,
      } as unknown as ReportStatusChangedEvent;

      gateway.onReportStatusChanged(changed);

      expect(server.to).toHaveBeenCalledWith([
        Rooms.role('super'),
        Rooms.commandCenter(CC_ID),
        Rooms.user(RESPONDER_ID),
      ]);
      expect(emit).toHaveBeenCalledWith(ReportEvents.STATUS_CHANGED, changed);
    });

    test('report status changes without a reporter skip the user room', () => {
      gateway.onReportStatusChanged({
        commandCenterId: CC_ID,
        assignedReporterId: null,
      } as unknown as ReportStatusChangedEvent);

      expect(server.to).toHaveBeenCalledWith([
        Rooms.role('super'),
        Rooms.commandCenter(CC_ID),
      ]);
    });
  });

  describe('authentication middleware', () => {
    beforeEach(() => {
      gateway.afterInit(server as unknown as Namespace);
    });

    test('accepts a token from handshake.auth and stores the user', async () => {
      jwt.verifyAsync.mockResolvedValue({
        sub: DRIVER_ID,
        role: Role.DRIVER,
        exp: 1_900_000_000,
      });
      const socket = makeSocket({
        handshake: { auth: { token: 'abc' }, headers: {} },
      });

      const error = await runAuth(socket);

      expect(error).toBeUndefined();
      expect(jwt.verifyAsync).toHaveBeenCalledWith('abc', {
        secret: 'test-secret',
      });
      expect(socket.data.user).toEqual({
        id: DRIVER_ID,
        role: Role.DRIVER,
        commandCenterId: null,
        expiresAt: 1_900_000_000,
      });
    });

    test('falls back to the Authorization Bearer header', async () => {
      jwt.verifyAsync.mockResolvedValue({
        sub: RESPONDER_ID,
        role: Role.RESPONDER,
        command_center_id: CC_ID,
      });
      const socket = makeSocket({
        handshake: { auth: {}, headers: { authorization: 'Bearer xyz' } },
      });

      const error = await runAuth(socket);

      expect(error).toBeUndefined();
      expect(jwt.verifyAsync).toHaveBeenCalledWith('xyz', {
        secret: 'test-secret',
      });
      expect(socket.data.user).toMatchObject({
        commandCenterId: CC_ID,
        expiresAt: null,
      });
    });

    test('rejects a connection with no token', async () => {
      const error = await runAuth(makeSocket());

      expect(error).toBeInstanceOf(Error);
      expect(error?.message).toBe('unauthorized');
      expect(jwt.verifyAsync).not.toHaveBeenCalled();
    });

    test('rejects an invalid token', async () => {
      jwt.verifyAsync.mockRejectedValue(new Error('jwt expired'));

      const error = await runAuth(
        makeSocket({ handshake: { auth: { token: 'bad' }, headers: {} } }),
      );

      expect(error?.message).toBe('unauthorized');
    });

    test('rejects a token that is not an access token (no role)', async () => {
      jwt.verifyAsync.mockResolvedValue({ sub: DRIVER_ID });

      const error = await runAuth(
        makeSocket({
          handshake: { auth: { token: 'refresh-like' }, headers: {} },
        }),
      );

      expect(error?.message).toBe('unauthorized');
    });
  });

  describe('handleConnection', () => {
    afterEach(() => {
      jest.useRealTimers();
    });

    test('disconnects a socket that has no authenticated user', () => {
      const socket = makeSocket();

      gateway.handleConnection(socket as unknown as Socket);

      expect(socket.disconnect).toHaveBeenCalledWith(true);
      expect(socket.join).not.toHaveBeenCalled();
    });

    test('joins the user, role and command center rooms', () => {
      const socket = makeSocket({
        data: {
          user: {
            id: RESPONDER_ID,
            role: Role.RESPONDER,
            commandCenterId: CC_ID,
            expiresAt: null,
          },
        },
      });

      gateway.handleConnection(socket as unknown as Socket);

      expect(socket.join).toHaveBeenCalledWith([
        Rooms.user(RESPONDER_ID),
        Rooms.role(Role.RESPONDER),
        Rooms.commandCenter(CC_ID),
      ]);
      expect(socket.disconnect).not.toHaveBeenCalled();
    });

    test('omits the command center room for users without one', () => {
      const socket = makeSocket({
        data: {
          user: {
            id: DRIVER_ID,
            role: Role.DRIVER,
            commandCenterId: null,
            expiresAt: null,
          },
        },
      });

      gateway.handleConnection(socket as unknown as Socket);

      expect(socket.join).toHaveBeenCalledWith([
        Rooms.user(DRIVER_ID),
        Rooms.role(Role.DRIVER),
      ]);
    });

    test('disconnects the socket when its token expires', () => {
      jest.useFakeTimers();
      const socket = makeSocket({
        data: {
          user: {
            id: DRIVER_ID,
            role: Role.DRIVER,
            commandCenterId: null,
            expiresAt: Math.floor(Date.now() / 1000) + 60,
          },
        },
      });

      gateway.handleConnection(socket as unknown as Socket);
      expect(socket.disconnect).not.toHaveBeenCalled();

      jest.advanceTimersByTime(61_000);

      expect(socket.disconnect).toHaveBeenCalledWith(true);
      expect(socket.once).toHaveBeenCalledWith(
        'disconnect',
        expect.any(Function),
      );
    });
  });
});

/* =====================================================================
 * INCIDENT REPORT CONTROLLER
 * ===================================================================== */

describe('IncidentReportController', () => {
  let service: {
    createReport: AsyncMock;
    getReportSummary: AsyncMock;
    listReports: AsyncMock;
    getReport: AsyncMock;
    updateReportDraft: AsyncMock;
    submitReport: AsyncMock;
    startReportReview: AsyncMock;
    approveReport: AsyncMock;
    requestReportRevision: AsyncMock;
  };
  let controller: IncidentReportController;

  const params = { reportId: REPORT_ID };

  beforeEach(() => {
    service = {
      createReport: jest.fn<AsyncFn>(),
      getReportSummary: jest.fn<AsyncFn>(),
      listReports: jest.fn<AsyncFn>(),
      getReport: jest.fn<AsyncFn>(),
      updateReportDraft: jest.fn<AsyncFn>(),
      submitReport: jest.fn<AsyncFn>().mockResolvedValue(undefined),
      startReportReview: jest.fn<AsyncFn>().mockResolvedValue(undefined),
      approveReport: jest.fn<AsyncFn>().mockResolvedValue(undefined),
      requestReportRevision: jest.fn<AsyncFn>().mockResolvedValue(undefined),
    };
    controller = new IncidentReportController(
      service as unknown as ConstructorParameters<
        typeof IncidentReportController
      >[0],
    );
  });

  test('create returns the new report id', async () => {
    service.createReport.mockResolvedValue(REPORT_ID);
    const dto = {
      incidentId: INCIDENT_ID,
    } as unknown as CreateIncidentReportDto;

    const result = await controller.create(dto, RESPONDER_ID);

    expect(service.createReport).toHaveBeenCalledWith(dto, RESPONDER_ID);
    expect(result).toEqual({ id: REPORT_ID });
  });

  test('list builds the actor from the JWT, with a null command center when absent', async () => {
    const query = {} as ListIncidentReportsQueryDto;
    service.listReports.mockResolvedValue({ items: [] });

    await controller.list(query, DRIVER_ID, Role.DRIVER, undefined);

    expect(service.listReports).toHaveBeenCalledWith(
      { id: DRIVER_ID, role: Role.DRIVER, commandCenterId: null },
      query,
    );
  });

  test('list passes the command center when the user has one', async () => {
    const query = {} as ListIncidentReportsQueryDto;
    service.listReports.mockResolvedValue({ items: [] });

    await controller.list(query, RESPONDER_ID, Role.RESPONDER, CC_ID);

    expect(service.listReports).toHaveBeenCalledWith(
      { id: RESPONDER_ID, role: Role.RESPONDER, commandCenterId: CC_ID },
      query,
    );
  });

  test('summary uses the same actor mapping', async () => {
    const query = {} as IncidentReportSummaryQueryDto;
    service.getReportSummary.mockResolvedValue({});

    await controller.summary(query, RESPONDER_ID, Role.ADMIN, CC_ID);

    expect(service.getReportSummary).toHaveBeenCalledWith(
      { id: RESPONDER_ID, role: Role.ADMIN, commandCenterId: CC_ID },
      query,
    );
  });

  test('getOne passes the report id and actor', async () => {
    service.getReport.mockResolvedValue({ id: REPORT_ID });

    const result = await controller.getOne(
      params,
      DRIVER_ID,
      Role.DRIVER,
      undefined,
    );

    expect(service.getReport).toHaveBeenCalledWith(REPORT_ID, {
      id: DRIVER_ID,
      role: Role.DRIVER,
      commandCenterId: null,
    });
    expect(result).toEqual({ id: REPORT_ID });
  });

  test('update delegates to updateReportDraft with the JWT user', async () => {
    const dto = {} as UpdateReportDraftDto;
    service.updateReportDraft.mockResolvedValue({ id: REPORT_ID });

    await controller.update(params, dto, RESPONDER_ID);

    expect(service.updateReportDraft).toHaveBeenCalledWith(
      REPORT_ID,
      RESPONDER_ID,
      dto,
    );
  });

  test('submit forwards only the disposition and returns nothing', async () => {
    const dto = {
      disposition: 'resolved_on_scene',
    } as unknown as SubmitIncidentReportDto;

    const result = await controller.submit(params, dto, RESPONDER_ID);

    expect(service.submitReport).toHaveBeenCalledWith(
      REPORT_ID,
      RESPONDER_ID,
      dto.disposition,
    );
    expect(result).toBeUndefined();
  });

  test('startReview uses the JWT user as the reviewer', async () => {
    await controller.startReview(params, 'admin-1');

    expect(service.startReportReview).toHaveBeenCalledWith(
      REPORT_ID,
      'admin-1',
    );
  });

  test('approve forwards the notes', async () => {
    await controller.approve(params, { notes: 'looks good' }, 'admin-1');

    expect(service.approveReport).toHaveBeenCalledWith(
      REPORT_ID,
      'admin-1',
      'looks good',
    );
  });

  test('requestRevision forwards the notes', async () => {
    await controller.requestRevision(
      params,
      { notes: 'add photos' },
      'admin-1',
    );

    expect(service.requestReportRevision).toHaveBeenCalledWith(
      REPORT_ID,
      'admin-1',
      'add photos',
    );
  });
});

/* =====================================================================
 * INCIDENT SERVICE (recordPeerResponse)
 * ===================================================================== */

describe('IncidentService', () => {
  const TEST_INCIDENT_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const TEST_PEER_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const TEST_OTHER_INCIDENT_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

  /**
   * Full-shape mock: `recordPeerResponse` calls `this.base(incident)` after
   * the state write, and `base()` reads `updated_at.toISOString()`. If
   * `updated_at` is missing, `base()` throws inside `safely(...)` — which
   * swallows the throw. The success-path tests would then pass without
   * the event ever being emitted. Include every field `base()` reads
   * (id, driver_id, claimed_by_id, updated_at) so the emit path is
   * actually exercised.
   */
  const mockOpenIncident: IncidentEntity = {
    id: TEST_INCIDENT_ID,
    driver_id: 'driver-id-1',
    claimed_by_id: null,
    status: IncidentStatus.DISPATCHING,
    threat_category: ThreatCategory.ASSIST,
    threat_level: ThreatLevel.CLEAR,
    severity: IncidentSeverity.MINOR,
    threat_type: ThreatType.OTHER,
    updated_at: new Date('2026-12-11T00:00:00.000Z'),
  } as unknown as IncidentEntity;

  let service: IncidentService;
  let incidentRepo: {
    findIncidentById: AsyncMock;
    findActiveCommitmentElsewhere: AsyncMock;
    recordPeerResponse: AsyncMock;
    findIncidentByIdRich: AsyncMock;
  };
  let reportRepo: Record<string, unknown>;
  let trackingService: Record<string, unknown>;
  let events: { emit: jest.Mock };

  beforeEach(() => {
    incidentRepo = {
      findIncidentById: jest.fn<AsyncFn>(),
      findActiveCommitmentElsewhere: jest.fn<AsyncFn>(),
      recordPeerResponse: jest.fn<AsyncFn>(),
      findIncidentByIdRich: jest.fn<AsyncFn>(),
    };
    reportRepo = {};
    trackingService = {};
    events = { emit: jest.fn() };

    service = new IncidentService(
      incidentRepo as unknown as ConstructorParameters<
        typeof IncidentService
      >[0],
      reportRepo as unknown as ConstructorParameters<typeof IncidentService>[1],
      trackingService as unknown as ConstructorParameters<
        typeof IncidentService
      >[2],
      events as unknown as EventEmitter2,
    );
  });

  describe('recordPeerResponse — single-commitment gate', () => {
    test.each([PeerResponseStatus.EN_ROUTE, PeerResponseStatus.ON_SCENE])(
      '%s is rejected when the peer is committed to another incident',
      async (status) => {
        incidentRepo.findIncidentById.mockResolvedValue(mockOpenIncident);
        incidentRepo.findActiveCommitmentElsewhere.mockResolvedValue(
          TEST_OTHER_INCIDENT_ID,
        );
        (isPeerHelpEligible as jest.Mock).mockReturnValue(true);

        await expect(
          service.recordPeerResponse(TEST_INCIDENT_ID, TEST_PEER_ID, status),
        ).rejects.toThrow(
          'You are already responding to another incident. Stand down there before responding to this one.',
        );

        expect(incidentRepo.findActiveCommitmentElsewhere).toHaveBeenCalledWith(
          TEST_PEER_ID,
          TEST_INCIDENT_ID,
        );
        expect(incidentRepo.recordPeerResponse).not.toHaveBeenCalled();
        expect(events.emit).not.toHaveBeenCalled();
      },
    );

    test.each([
      PeerResponseStatus.NOTIFIED,
      PeerResponseStatus.ACKNOWLEDGED,
      PeerResponseStatus.STOOD_DOWN,
    ])('%s does not consult the commitment gate', async (status) => {
      incidentRepo.findIncidentById.mockResolvedValue(mockOpenIncident);
      (isPeerHelpEligible as jest.Mock).mockReturnValue(true);
      incidentRepo.recordPeerResponse.mockResolvedValue(true);
      incidentRepo.findIncidentByIdRich.mockResolvedValue(mockOpenIncident);

      await service.recordPeerResponse(TEST_INCIDENT_ID, TEST_PEER_ID, status);

      expect(incidentRepo.findActiveCommitmentElsewhere).not.toHaveBeenCalled();
      expect(incidentRepo.recordPeerResponse).toHaveBeenCalledWith(
        TEST_INCIDENT_ID,
        TEST_PEER_ID,
        status,
      );
    });

    test('en_route on the incident the peer is already committed to passes and emits', async () => {
      incidentRepo.findIncidentById.mockResolvedValue(mockOpenIncident);
      incidentRepo.findActiveCommitmentElsewhere.mockResolvedValue(null);
      (isPeerHelpEligible as jest.Mock).mockReturnValue(true);
      incidentRepo.recordPeerResponse.mockResolvedValue(true);
      incidentRepo.findIncidentByIdRich.mockResolvedValue(mockOpenIncident);

      await expect(
        service.recordPeerResponse(
          TEST_INCIDENT_ID,
          TEST_PEER_ID,
          PeerResponseStatus.EN_ROUTE,
        ),
      ).resolves.toBeUndefined();

      expect(incidentRepo.recordPeerResponse).toHaveBeenCalledWith(
        TEST_INCIDENT_ID,
        TEST_PEER_ID,
        PeerResponseStatus.EN_ROUTE,
      );
      // Critical: with `updated_at` populated on the mock, `base()` no
      // longer throws, so the emit actually fires. Verify it here so a
      // future regression that silently swallows the emit fails loudly.
      expect(events.emit).toHaveBeenCalledWith(
        IncidentEvents.PEER_RESPONDED,
        expect.objectContaining({
          incidentId: TEST_INCIDENT_ID,
          peerDriverId: TEST_PEER_ID,
          peerStatus: PeerResponseStatus.EN_ROUTE,
        }),
      );
    });

    test('on_scene on the same incident passes (advance from en_route)', async () => {
      incidentRepo.findIncidentById.mockResolvedValue(mockOpenIncident);
      incidentRepo.findActiveCommitmentElsewhere.mockResolvedValue(null);
      (isPeerHelpEligible as jest.Mock).mockReturnValue(true);
      incidentRepo.recordPeerResponse.mockResolvedValue(true);
      incidentRepo.findIncidentByIdRich.mockResolvedValue(mockOpenIncident);

      await service.recordPeerResponse(
        TEST_INCIDENT_ID,
        TEST_PEER_ID,
        PeerResponseStatus.ON_SCENE,
      );

      expect(incidentRepo.recordPeerResponse).toHaveBeenCalledWith(
        TEST_INCIDENT_ID,
        TEST_PEER_ID,
        PeerResponseStatus.ON_SCENE,
      );
    });

    test('rejects with 409 ConflictException, not 403 ForbiddenException', async () => {
      incidentRepo.findIncidentById.mockResolvedValue(mockOpenIncident);
      incidentRepo.findActiveCommitmentElsewhere.mockResolvedValue(
        TEST_OTHER_INCIDENT_ID,
      );
      (isPeerHelpEligible as jest.Mock).mockReturnValue(true);

      const error = await service
        .recordPeerResponse(
          TEST_INCIDENT_ID,
          TEST_PEER_ID,
          PeerResponseStatus.EN_ROUTE,
        )
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ConflictException);
      expect((error as ConflictException).getStatus()).toBe(409);
    });
  });

  describe('recordPeerResponse — pre-existing gates still fire', () => {
    test('incident-not-found beats the commitment gate', async () => {
      incidentRepo.findIncidentById.mockResolvedValue(null);

      await expect(
        service.recordPeerResponse(
          TEST_INCIDENT_ID,
          TEST_PEER_ID,
          PeerResponseStatus.EN_ROUTE,
        ),
      ).rejects.toThrow('Incident not found');

      expect(incidentRepo.findActiveCommitmentElsewhere).not.toHaveBeenCalled();
    });

    test('closed incident beats the commitment gate', async () => {
      incidentRepo.findIncidentById.mockResolvedValue({
        ...mockOpenIncident,
        status: IncidentStatus.RESOLVED,
      });

      await expect(
        service.recordPeerResponse(
          TEST_INCIDENT_ID,
          TEST_PEER_ID,
          PeerResponseStatus.EN_ROUTE,
        ),
      ).rejects.toThrow('This incident is already closed');

      expect(incidentRepo.findActiveCommitmentElsewhere).not.toHaveBeenCalled();
    });

    test('safety refusal beats the commitment gate (peer needs the safety message, not "you are busy")', async () => {
      incidentRepo.findIncidentById.mockResolvedValue(mockOpenIncident);
      (isPeerHelpEligible as jest.Mock).mockReturnValue(false);

      await expect(
        service.recordPeerResponse(
          TEST_INCIDENT_ID,
          TEST_PEER_ID,
          PeerResponseStatus.EN_ROUTE,
        ),
      ).rejects.toThrow(
        'This incident is too dangerous for riders to attend. Please keep clear of the area.',
      );

      // The safety check must run BEFORE the commitment check — a peer
      // attempting to respond to a HAZARD must see the safety refusal,
      // not "you are already responding elsewhere."
      expect(incidentRepo.findActiveCommitmentElsewhere).not.toHaveBeenCalled();
    });

    test('peer-not-notified refusal fires AFTER the commitment gate', async () => {
      incidentRepo.findIncidentById.mockResolvedValue(mockOpenIncident);
      incidentRepo.findActiveCommitmentElsewhere.mockResolvedValue(null);
      (isPeerHelpEligible as jest.Mock).mockReturnValue(true);
      incidentRepo.recordPeerResponse.mockResolvedValue(false);

      await expect(
        service.recordPeerResponse(
          TEST_INCIDENT_ID,
          TEST_PEER_ID,
          PeerResponseStatus.ACKNOWLEDGED,
        ),
      ).rejects.toThrow('You were not notified about this incident');
    });
  });
});
