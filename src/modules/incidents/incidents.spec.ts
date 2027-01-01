/**
 * Incidents Module Unit Tests
 *
 * Covers:
 * - SlaSweeperService: orphaned + stalled-claim escalation
 * - PeerDispatchService: eligibility gate, spatial search, verification, persistence
 * - TrackingService: lead snapshot, arrival distance, multi-claimant GPS pings
 * - IncidentGateway: room routing, auth middleware, connection handling, rich payloads
 * - IncidentReportController: actor building and service delegation
 * - IncidentService: lifecycle, escalation, reports (success, failure, fast-fail)
 * - IncidentController: role gates
 * - Repositories: claim cap, stalled-claim SQL, responder report scope
 * - Driver detail masking: rule, gateway recipients, repository reads
 */
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import {
  describe,
  test,
  expect,
  beforeEach,
  afterEach,
  jest,
} from '@jest/globals';
import { Logger } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import type { ConfigService } from '@nestjs/config';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import type { Socket, Namespace } from 'socket.io';

import { Role } from '../../common/enums/role-enum';
import { SlaSweeperService } from './sla-sweeper.service';
import { PeerDispatchService } from './peer-dispatch.service';
import { TrackingService } from './incident-tracking.service';
import { IncidentGateway } from './incidents.gateway';
import { IncidentReportController } from './incidents-report.controller';
import { IncidentService } from './incidents.service';
import { IncidentController } from './incidents.controller';
import { IncidentRepository } from './incidents.repository';
import { IncidentReportRepository } from './incidents-report.repository';
import { ArrivalConfirmationMethod } from './enums/arrival-confirmation-method.enum';
import { IncidentOutcome } from './enums/incident-outcome.enum';
import { EscalationReason } from './enums/escalation-reason.enum';
import { IncidentStatus } from './enums/incident-status.enum';
import { IncidentSeverity } from './enums/incident-severity.enum';
import { ThreatCategory } from './enums/threat-category.enum';
import { ThreatLevel } from './enums/threat-level.enum';
import { ThreatType } from './enums/threat-type.enum';
import { TriggerSource } from './enums/trigger-source.enum';
import { PeerResponseStatus } from './enums/peer-response-status.enum';
import { IncidentEvents, ReportEvents, Rooms } from './events/incident-events';
import type {
  IncidentCreatedEvent,
  IncidentEscalatedEvent,
  IncidentPeerStandDownEvent,
  IncidentStatusChangedEvent,
  ReportStatusChangedEvent,
} from './events/incident-events';
import { isPeerHelpEligible } from './utils/peer-help-policy.util';
import {
  canSeeDriverDetails,
  toIdentificationBrief,
} from './utils/driver-brief-masking.util';
import type { DriverBrief } from './interfaces/driver-brief.interface';
import {
  InvalidCursorError,
  queryRows,
} from '../../common/utils/cursor-pagination-helper.util';
import type { CreateIncidentReportDto } from './dto/create-incident-report.dto';
import type { UpdateReportDraftDto } from './dto/report-draft.dto';
import type { SubmitIncidentReportDto } from './dto/submit-incident-report.dto';
import type { ListIncidentReportsQueryDto } from './dto/list-incident-report-query.dto';
import type { IncidentReportSummaryQueryDto } from './dto/incident-report-summary.dto';
import type { NearbyUser } from '../redis/redis.service';

/* =====================================================================
 * MODULE MOCKS (hoisted above the imports at runtime)
 * ===================================================================== */

jest.mock('./utils/peer-help-policy.util', () => ({
  ...jest.requireActual<object>('./utils/peer-help-policy.util'),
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
  claimants: [],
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

/** Receives every Logger.error call, so tests never read the unbound method. */
let errorLog: jest.Mock;

beforeEach(() => {
  errorLog = jest.fn();
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'error').mockImplementation(errorLog);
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
  let redisRaw: { duplicate: jest.Mock };
  let redis: { getFresh: AsyncMock };
  let events: { emit: jest.Mock };
  let service: TrackingService;

  const row = (overrides: Record<string, unknown> = {}) => ({
    id: INCIDENT_ID,
    incident_id: INCIDENT_ID,
    lng: 121.0,
    lat: 14.6,
    claimed_by_id: RESPONDER_ID,
    status: IncidentStatus.EN_ROUTE,
    assignment_status: 'EN_ROUTE',
    f_name: 'Juan',
    l_name: 'Cruz',
    ...overrides,
  });

  /** About 111 m north of the incident. */
  const fix = () => ({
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
    redisRaw = { duplicate: jest.fn(() => subscriber) };
    redis = { getFresh: jest.fn<AsyncFn>().mockResolvedValue(null) };
    events = { emit: jest.fn() };
    queryRowsMock.mockReset();
    queryRowsMock.mockResolvedValue([]);
    service = new TrackingService(
      {} as unknown as ConstructorParameters<typeof TrackingService>[0],
      redis as unknown as ConstructorParameters<typeof TrackingService>[1],
      redisRaw as unknown as ConstructorParameters<typeof TrackingService>[2],
      events as unknown as EventEmitter2,
    );
  });

  describe('computeTracking', () => {
    test('returns null for a missing incident without reading GPS', async () => {
      expect(await service.computeTracking(INCIDENT_ID)).toBeNull();
      expect(redis.getFresh).not.toHaveBeenCalled();
    });

    test('returns an empty snapshot when unclaimed', async () => {
      queryRowsMock.mockResolvedValue([
        row({ claimed_by_id: null, f_name: null, assignment_status: null }),
      ]);
      expect(await service.computeTracking(INCIDENT_ID)).toMatchObject({
        responder_id: null,
        responder_name: null,
        distance_meters: null,
        is_live: false,
      });
      expect(redis.getFresh).not.toHaveBeenCalled();
    });

    test.each([
      [IncidentStatus.RESOLVED, 'ARRIVED'],
      [IncidentStatus.CANCELLED, 'STOOD_DOWN'],
      [IncidentStatus.ON_SCENE, 'ARRIVED'],
    ])('gives zero ETA for %s / %s', async (status, assignment_status) => {
      queryRowsMock.mockResolvedValue([row({ status, assignment_status })]);
      expect(await service.computeTracking(INCIDENT_ID)).toMatchObject({
        distance_meters: 0,
        eta_seconds: 0,
        is_live: false,
      });
    });

    test.each([IncidentStatus.ON_SCENE, IncidentStatus.ESCALATED])(
      'stays live for an en-route lead while the incident is %s',
      async (status) => {
        queryRowsMock.mockResolvedValue([row({ status })]);
        redis.getFresh.mockResolvedValue(fix());
        const result = await service.computeTracking(INCIDENT_ID);
        expect(redis.getFresh).toHaveBeenCalledWith(RESPONDER_ID, 90_000);
        expect(result?.is_live).toBe(true);
        expect(result?.distance_meters).toBeGreaterThan(100);
        expect(result?.distance_meters).toBeLessThan(125);
        expect(result?.eta_seconds).toBeGreaterThan(10);
        expect(result?.eta_seconds).toBeLessThan(16);
      },
    );

    test.each(['STOOD_DOWN', 'OFFERED', null])(
      'does not track a lead whose assignment is %s',
      async (assignment_status) => {
        queryRowsMock.mockResolvedValue([row({ assignment_status })]);
        const result = await service.computeTracking(INCIDENT_ID);
        expect(result).toMatchObject({ distance_meters: null, is_live: false });
        expect(redis.getFresh).not.toHaveBeenCalled();
      },
    );

    test('returns null metrics without a fresh fix', async () => {
      queryRowsMock.mockResolvedValue([row({ l_name: null })]);
      expect(await service.computeTracking(INCIDENT_ID)).toMatchObject({
        responder_name: null,
        distance_meters: null,
        eta_seconds: null,
        is_live: false,
      });
    });

    test('propagates a database failure', async () => {
      queryRowsMock.mockRejectedValue(new Error('db down'));
      await expect(service.computeTracking(INCIDENT_ID)).rejects.toThrow(
        'db down',
      );
    });
  });

  describe('computeDistanceForResponder', () => {
    const call = () =>
      service.computeDistanceForResponder(INCIDENT_ID, RESPONDER_ID);

    test('returns null for a missing incident', async () => {
      expect(await call()).toBeNull();
      expect(redis.getFresh).not.toHaveBeenCalled();
    });

    test('returns a null distance without a fix', async () => {
      queryRowsMock.mockResolvedValue([row()]);
      expect(await call()).toEqual({ distance_meters: null });
    });

    test('returns the distance with a fix', async () => {
      queryRowsMock.mockResolvedValue([row()]);
      redis.getFresh.mockResolvedValue(fix());
      expect((await call())?.distance_meters).toBeGreaterThan(100);
    });
  });

  describe('GPS ping handling', () => {
    const ping = async () => {
      await service.onModuleInit();
      handlers['pmessage']('gps:updates:*', `gps:updates:${RESPONDER_ID}`);
      await flush();
    };

    test('subscribes on a duplicated connection', async () => {
      await service.onModuleInit();
      expect(redisRaw.duplicate).toHaveBeenCalled();
      expect(subscriber.psubscribe).toHaveBeenCalledWith('gps:updates:*');
    });

    test('queries only travelling assignments and skips GPS when none', async () => {
      await ping();
      expect(queryRowsMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.stringContaining("a.status IN ('CLAIMED', 'EN_ROUTE')"),
        [RESPONDER_ID],
      );
      expect(redis.getFresh).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    test('emits one update per active incident', async () => {
      queryRowsMock.mockResolvedValue([row(), row({ incident_id: 'inc-2' })]);
      redis.getFresh.mockResolvedValue(fix());
      await ping();
      expect(events.emit).toHaveBeenCalledTimes(2);
      expect(events.emit).toHaveBeenCalledWith(
        IncidentEvents.TRACKING_UPDATED,
        expect.objectContaining({
          incidentId: 'inc-2',
          responderId: RESPONDER_ID,
          responderName: 'Juan Cruz',
        }),
      );
    });

    test('does not emit without a fresh fix', async () => {
      queryRowsMock.mockResolvedValue([row()]);
      await ping();
      expect(events.emit).not.toHaveBeenCalled();
    });

    test('logs a database failure instead of throwing', async () => {
      queryRowsMock.mockRejectedValue(new Error('db down'));
      await ping();
      expect(errorLog).toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    test('logs a Redis failure instead of throwing', async () => {
      queryRowsMock.mockResolvedValue([row()]);
      redis.getFresh.mockRejectedValue(new Error('redis down'));
      await ping();
      expect(errorLog).toHaveBeenCalled();
    });
  });

  describe('onModuleDestroy', () => {
    test('unsubscribes and quits', async () => {
      await service.onModuleInit();
      await service.onModuleDestroy();
      expect(subscriber.punsubscribe).toHaveBeenCalledWith('gps:updates:*');
      expect(subscriber.quit).toHaveBeenCalled();
    });

    test('swallows unsubscribe and quit failures', async () => {
      subscriber.punsubscribe.mockRejectedValue(new Error('x'));
      subscriber.quit.mockRejectedValue(new Error('y'));
      await service.onModuleInit();
      await expect(service.onModuleDestroy()).resolves.toBeUndefined();
    });

    test('is safe before init', async () => {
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
    disconnected: boolean;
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
  let incidents: { findActiveIncidentIdsForUser: AsyncMock };

  const makeSocket = (overrides: Partial<FakeSocket> = {}): FakeSocket => ({
    handshake: { auth: {}, headers: {} },
    data: {},
    disconnected: false,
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

    incidents = {
      findActiveIncidentIdsForUser: jest.fn<AsyncFn>().mockResolvedValue([]),
    };

    gateway = new IncidentGateway(
      jwt as unknown as JwtService,
      config as unknown as ConfigService,
      incidents as unknown as ConstructorParameters<typeof IncidentGateway>[2],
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

    test('STATUS_CHANGED joins every claimant to the incident room', () => {
      gateway.onStatusChanged({
        incidentId: INCIDENT_ID,
        driverId: null,
        claimedById: 'r1',
        claimants: [{ user_id: 'r1' }, { user_id: 'r2' }],
      } as unknown as IncidentStatusChangedEvent);

      expect(server.in).toHaveBeenCalledWith(Rooms.user('r1'));
      expect(server.in).toHaveBeenCalledWith(Rooms.user('r2'));
      expect(socketsJoin).toHaveBeenCalledTimes(2);
    });

    test('TRACKING_UPDATED only reaches the incident room', () => {
      gateway.onTrackingUpdated({ incidentId: INCIDENT_ID } as never);
      expect(server.to).toHaveBeenCalledWith([Rooms.incident(INCIDENT_ID)]);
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
      expect(incidents.findActiveIncidentIdsForUser).not.toHaveBeenCalled();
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

    const userSocket = (role: Role, commandCenterId: string | null) =>
      makeSocket({
        data: {
          user: { id: RESPONDER_ID, role, commandCenterId, expiresAt: null },
        },
      });

    test.each([
      [Role.ADMIN, CC_ID],
      [Role.RESPONDER, null],
    ])('rejoins incident rooms for %s', async (role, expectedCc) => {
      incidents.findActiveIncidentIdsForUser.mockResolvedValue([INCIDENT_ID]);
      const socket = userSocket(role, CC_ID);

      gateway.handleConnection(socket as unknown as Socket);
      await flush();

      expect(incidents.findActiveIncidentIdsForUser).toHaveBeenCalledWith(
        RESPONDER_ID,
        expectedCc,
      );
      expect(socket.join).toHaveBeenLastCalledWith([
        Rooms.incident(INCIDENT_ID),
      ]);
    });

    test('does not join when the socket already disconnected', async () => {
      incidents.findActiveIncidentIdsForUser.mockResolvedValue([INCIDENT_ID]);
      const socket = userSocket(Role.RESPONDER, null);
      socket.disconnected = true;

      gateway.handleConnection(socket as unknown as Socket);
      await flush();

      expect(socket.join).toHaveBeenCalledTimes(1);
    });

    test('logs a failed room lookup and keeps the connection', async () => {
      incidents.findActiveIncidentIdsForUser.mockRejectedValue(new Error('x'));
      const socket = userSocket(Role.RESPONDER, null);

      gateway.handleConnection(socket as unknown as Socket);
      await flush();

      expect(errorLog).toHaveBeenCalled();
      expect(socket.disconnect).not.toHaveBeenCalled();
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
 * INCIDENT SERVICE
 * ===================================================================== */

/** Every property is a jest mock, created on first use. */
const autoMock = (): Record<string, AsyncMock> =>
  new Proxy({} as Record<string, AsyncMock>, {
    get: (target, key: string) => (target[key] ??= jest.fn<AsyncFn>()),
  });

describe('IncidentService', () => {
  let repo: Record<string, AsyncMock>;
  let reports: Record<string, AsyncMock>;
  let tracking: Record<string, AsyncMock>;
  let events: { emit: jest.Mock };
  let service: IncidentService;

  const incident = (overrides: Record<string, unknown> = {}) => ({
    id: INCIDENT_ID,
    driver_id: DRIVER_ID,
    claimed_by_id: RESPONDER_ID,
    claimants: [{ user_id: RESPONDER_ID }, { user_id: 'resp-2' }],
    status: IncidentStatus.CLAIMED,
    updated_at: new Date(),
    ...overrides,
  });

  const dto = (overrides: Record<string, unknown> = {}) =>
    ({
      trigger_source: TriggerSource.MANUAL_SOS,
      threat_type: ThreatType.OTHER,
      threat_category: ThreatCategory.ASSIST,
      location: { latitude: 14.6, longitude: 121.0 },
      evidence: [],
      ...overrides,
    }) as never;

  const emitted = (name: string) =>
    events.emit.mock.calls.filter((c) => c[0] === name);

  const pgError = (code: string) => Object.assign(new Error(code), { code });

  beforeEach(() => {
    repo = autoMock();
    reports = autoMock();
    tracking = autoMock();
    events = { emit: jest.fn() };
    repo.findIncidentById.mockResolvedValue(incident());
    repo.findIncidentByIdRich.mockResolvedValue(incident());
    service = new IncidentService(
      repo as never,
      reports as never,
      tracking as never,
      events as unknown as EventEmitter2,
    );
  });

  describe('createIncident', () => {
    test('persists and emits CREATED', async () => {
      repo.createIncident.mockResolvedValue(INCIDENT_ID);
      await expect(service.createIncident(dto(), DRIVER_ID)).resolves.toBe(
        INCIDENT_ID,
      );
      expect(emitted(IncidentEvents.CREATED)).toHaveLength(1);
    });

    test.each([
      [{ threat_type: ThreatType.GUN }, DRIVER_ID],
      [{ threat_type: ThreatType.BLADE }, DRIVER_ID],
      [{ threat_type: ThreatType.CONFRONTATION }, DRIVER_ID],
      [{ trigger_source: TriggerSource.EDGE_AI }, DRIVER_ID],
      [{}, null],
    ])('fails fast for %o (driver %s)', async (overrides, driverId) => {
      await expect(
        service.createIncident(dto(overrides), driverId),
      ).rejects.toThrow(BadRequestException);
      expect(repo.createIncident).not.toHaveBeenCalled();
    });

    test('maps a foreign key violation to 400', async () => {
      repo.createIncident.mockRejectedValue(pgError('23503'));
      await expect(service.createIncident(dto(), DRIVER_ID)).rejects.toThrow(
        BadRequestException,
      );
    });

    test('fails when no id is returned', async () => {
      repo.createIncident.mockResolvedValue(null);
      await expect(service.createIncident(dto(), DRIVER_ID)).rejects.toThrow(
        InternalServerErrorException,
      );
      expect(events.emit).not.toHaveBeenCalled();
    });

    test('edge: requires an identifier before any lookup', async () => {
      await expect(service.createEdgeIncident(dto())).rejects.toThrow(
        BadRequestException,
      );
      expect(repo.getDeviceAndDriver).not.toHaveBeenCalled();
    });

    test.each([null, { deviceId: 'd', driverId: null }])(
      'edge: rejects device lookup %o',
      async (found) => {
        repo.getDeviceAndDriver.mockResolvedValue(found);
        await expect(
          service.createEdgeIncident(dto({ device_id: 'd' })),
        ).rejects.toThrow(BadRequestException);
        expect(repo.createIncident).not.toHaveBeenCalled();
      },
    );
  });

  describe('claim and movement', () => {
    test('claim success announces the status', async () => {
      repo.claimIncident.mockResolvedValue('claimed');
      await service.claimIncident(INCIDENT_ID, RESPONDER_ID);
      expect(emitted(IncidentEvents.STATUS_CHANGED)).toHaveLength(1);
    });

    test.each(['cap_reached', 'no_offer'])(
      'claim %s is 409',
      async (result) => {
        repo.claimIncident.mockResolvedValue(result);
        await expect(
          service.claimIncident(INCIDENT_ID, RESPONDER_ID),
        ).rejects.toThrow(ConflictException);
        expect(events.emit).not.toHaveBeenCalled();
      },
    );

    test.each(['23514', '40P01', '23505'])(
      'claim pg %s is 409',
      async (code) => {
        repo.claimIncident.mockRejectedValue(pgError(code));
        await expect(
          service.claimIncident(INCIDENT_ID, RESPONDER_ID),
        ).rejects.toThrow(ConflictException);
      },
    );

    test('claim rethrows unknown errors', async () => {
      repo.claimIncident.mockRejectedValue(new Error('boom'));
      await expect(
        service.claimIncident(INCIDENT_ID, RESPONDER_ID),
      ).rejects.toThrow('boom');
    });

    test('a publish failure does not fail a successful claim', async () => {
      repo.claimIncident.mockResolvedValue('claimed');
      repo.findIncidentByIdRich.mockRejectedValue(new Error('x'));
      await expect(
        service.claimIncident(INCIDENT_ID, RESPONDER_ID),
      ).resolves.toBeUndefined();
    });

    test.each(['markEnRoute', 'standDown', 'requestVerification'] as const)(
      '%s: success announces, failure is 409',
      async (method) => {
        repo[method].mockResolvedValueOnce(true).mockResolvedValueOnce(false);
        await service[method](INCIDENT_ID, RESPONDER_ID);
        expect(emitted(IncidentEvents.STATUS_CHANGED)).toHaveLength(1);
        await expect(
          service[method](INCIDENT_ID, RESPONDER_ID),
        ).rejects.toThrow(ConflictException);
      },
    );

    const arrive = (method = ArrivalConfirmationMethod.GPS) =>
      service.markArrived(INCIDENT_ID, RESPONDER_ID, method, null);

    test.each([
      [null, ArrivalConfirmationMethod.GPS, NotFoundException],
      [
        { distance_meters: 31 },
        ArrivalConfirmationMethod.MANUAL,
        BadRequestException,
      ],
      [
        { distance_meters: null },
        ArrivalConfirmationMethod.GPS,
        BadRequestException,
      ],
    ])('arrival fails fast for %o', async (distance, method, error) => {
      tracking.computeDistanceForResponder.mockResolvedValue(distance);
      await expect(arrive(method)).rejects.toThrow(error);
      expect(repo.markArrived).not.toHaveBeenCalled();
    });

    test.each([
      [30, ArrivalConfirmationMethod.GPS],
      [null, ArrivalConfirmationMethod.MANUAL],
    ])('arrival allows distance %s by %s', async (distance_meters, method) => {
      tracking.computeDistanceForResponder.mockResolvedValue({
        distance_meters,
      });
      repo.markArrived.mockResolvedValue(true);
      await expect(arrive(method)).resolves.toBeUndefined();
    });

    test('arrival without an active claim is 409', async () => {
      tracking.computeDistanceForResponder.mockResolvedValue({
        distance_meters: 1,
      });
      repo.markArrived.mockResolvedValue(false);
      await expect(arrive()).rejects.toThrow(ConflictException);
    });
  });

  describe('verify, resolve, assess, cancel', () => {
    test.each([
      ['not_found', NotFoundException],
      ['forbidden', ForbiddenException],
      ['own_claim', ForbiddenException],
      ['not_verifiable', ConflictException],
    ])('verify %s', async (result, error) => {
      repo.verifyIncident.mockResolvedValue(result);
      await expect(
        service.verifyIncident(INCIDENT_ID, RESPONDER_ID),
      ).rejects.toThrow(error);
      expect(events.emit).not.toHaveBeenCalled();
    });

    test('verify success emits VERIFIED', async () => {
      repo.verifyIncident.mockResolvedValue('verified');
      await service.verifyIncident(INCIDENT_ID, RESPONDER_ID);
      expect(emitted(IncidentEvents.VERIFIED)).toHaveLength(1);
    });

    const resolve = () =>
      service.resolveIncident(
        INCIDENT_ID,
        IncidentOutcome.CONFIRMED,
        RESPONDER_ID,
      );

    test.each([
      ['not_found', NotFoundException],
      ['forbidden', ForbiddenException],
      ['invalid_outcome', BadRequestException],
      ['needs_verification', ConflictException],
      ['not_resolvable', ConflictException],
    ])('resolve %s', async (result, error) => {
      repo.resolveIncidentAndStandDownPeers.mockResolvedValue({
        result,
        standDownPeerIds: [],
      });
      await expect(resolve()).rejects.toThrow(error);
      expect(events.emit).not.toHaveBeenCalled();
    });

    test('resolve notifies peers and every active responder', async () => {
      repo.resolveIncidentAndStandDownPeers.mockResolvedValue({
        result: 'resolved',
        standDownPeerIds: ['p1'],
      });
      repo.getActiveResponderIdsOnIncident.mockResolvedValue(['r1', 'r2']);
      await resolve();
      expect(emitted(IncidentEvents.PEER_STAND_DOWN)).toHaveLength(1);
      expect(emitted('notification.created')).toHaveLength(2);
    });

    test.each([
      ['not_found', NotFoundException],
      ['forbidden', ForbiddenException],
      ['closed', ConflictException],
    ])('threat level and severity: %s', async (result, error) => {
      repo.updateThreatLevel.mockResolvedValue({ result });
      repo.updateSeverity.mockResolvedValue({ result, standDownPeerIds: [] });
      await expect(
        service.updateThreatLevel(INCIDENT_ID, ThreatLevel.CLEAR, RESPONDER_ID),
      ).rejects.toThrow(error);
      await expect(
        service.updateSeverity(
          INCIDENT_ID,
          IncidentSeverity.MINOR,
          RESPONDER_ID,
        ),
      ).rejects.toThrow(error);
    });

    test.each(['unchanged', 'updated'])(
      'threat level and severity: %s',
      async (result) => {
        const outcome = { result, standDownPeerIds: [] };
        repo.updateThreatLevel.mockResolvedValue(outcome);
        repo.updateSeverity.mockResolvedValue(outcome);
        await service.updateThreatLevel(INCIDENT_ID, ThreatLevel.CLEAR, null);
        await service.updateSeverity(
          INCIDENT_ID,
          IncidentSeverity.MINOR,
          RESPONDER_ID,
        );
        expect(events.emit).toHaveBeenCalledTimes(result === 'updated' ? 2 : 0);
      },
    );

    test('cancel success and failure', async () => {
      repo.cancelIncidentAndStandDownPeers
        .mockResolvedValueOnce({ cancelled: true, standDownPeerIds: ['p1'] })
        .mockResolvedValueOnce({ cancelled: false, standDownPeerIds: [] });
      await service.cancelIncident(INCIDENT_ID, DRIVER_ID);
      expect(emitted(IncidentEvents.STATUS_CHANGED)).toHaveLength(1);
      await expect(
        service.cancelIncident(INCIDENT_ID, DRIVER_ID),
      ).rejects.toThrow(ConflictException);
    });
  });

  describe('escalation and assignment', () => {
    const escalate = () =>
      service.escalateIncident(
        INCIDENT_ID,
        CC_ID,
        EscalationReason.MANUAL_INTERVENTION,
        RESPONDER_ID,
      );

    test('notifies every claimant', async () => {
      repo.escalateIncident.mockResolvedValue({
        result: 'escalated',
        escalationId: 'e1',
      });
      await expect(escalate()).resolves.toBe('e1');
      expect(emitted(IncidentEvents.ESCALATED)).toHaveLength(1);
      expect(emitted('notification.created')).toHaveLength(2);
    });

    test.each([
      ['not_found', NotFoundException],
      ['already_escalated', ConflictException],
      ['forbidden', ForbiddenException],
      ['not_claimable', ConflictException],
    ])('escalate %s', async (result, error) => {
      repo.escalateIncident.mockResolvedValue({ result });
      await expect(escalate()).rejects.toThrow(error);
      expect(events.emit).not.toHaveBeenCalled();
    });

    test('escalate to an unknown command center is 404', async () => {
      repo.escalateIncident.mockRejectedValue(pgError('23503'));
      await expect(escalate()).rejects.toThrow(NotFoundException);
    });

    const assign = () =>
      service.assignResponderByCenter(INCIDENT_ID, RESPONDER_ID, 'admin');

    test('assigns only on ESCALATED incidents', async () => {
      await expect(assign()).rejects.toThrow(ConflictException);
      expect(repo.createCenterAssignment).not.toHaveBeenCalled();

      repo.findIncidentById.mockResolvedValue(
        incident({ status: IncidentStatus.ESCALATED }),
      );
      repo.createCenterAssignment.mockResolvedValue('a1');
      await expect(assign()).resolves.toBe('a1');
    });

    test.each([
      ['23505', ConflictException],
      ['23503', NotFoundException],
    ])('assignment pg %s', async (code, error) => {
      repo.findIncidentById.mockResolvedValue(
        incident({ status: IncidentStatus.ESCALATED }),
      );
      repo.createCenterAssignment.mockRejectedValue(pgError(code));
      await expect(assign()).rejects.toThrow(error);
    });

    test('SLA handler skips a claimed incident', async () => {
      repo.isIncidentUnclaimed.mockResolvedValue(false);
      await service.handleSlaTimeout({ incidentId: INCIDENT_ID });
      expect(repo.escalateIncident).not.toHaveBeenCalled();
    });

    test('SLA handler stops without a command center', async () => {
      repo.isIncidentUnclaimed.mockResolvedValue(true);
      repo.findFirstCommandCenterId.mockResolvedValue(null);
      await service.handleSlaTimeout({ incidentId: INCIDENT_ID });
      expect(repo.escalateIncident).not.toHaveBeenCalled();
    });

    test('SLA handler swallows failures', async () => {
      repo.isIncidentUnclaimed.mockRejectedValue(new Error('x'));
      await expect(
        service.handleSlaTimeout({ incidentId: INCIDENT_ID }),
      ).resolves.toBeUndefined();
    });
  });

  describe('reads', () => {
    test('forbidden view fails before loading', async () => {
      repo.canUserViewIncident.mockResolvedValue(false);
      await expect(
        service.getIncidentForUser(INCIDENT_ID, 'u', Role.DRIVER),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        service.getTimeline(INCIDENT_ID, 'u', Role.DRIVER),
      ).rejects.toThrow(ForbiddenException);
      expect(repo.findIncidentByIdForActor).not.toHaveBeenCalled();
      expect(repo.getIncidentTimeline).not.toHaveBeenCalled();
    });

    test('maps an invalid cursor to 400', async () => {
      repo.findIncidentsByStatus.mockRejectedValue(
        Object.create(InvalidCursorError.prototype),
      );
      await expect(service.listIncidentsByStatus([])).rejects.toThrow(
        BadRequestException,
      );
    });
  });

  describe('reports', () => {
    const create = () =>
      service.createReport({ incident_id: INCIDENT_ID } as never, RESPONDER_ID);

    test('only the earliest claimant can create', async () => {
      repo.isEarliestActiveClaimantForCC.mockResolvedValue(false);
      await expect(create()).rejects.toThrow(ForbiddenException);
      expect(reports.createReport).not.toHaveBeenCalled();
    });

    test('creates a report', async () => {
      repo.isEarliestActiveClaimantForCC.mockResolvedValue(true);
      reports.createReport.mockResolvedValue(REPORT_ID);
      await expect(create()).resolves.toBe(REPORT_ID);
    });

    test.each([
      ['23505', ConflictException],
      ['23503', NotFoundException],
      ['23514', BadRequestException],
    ])('create pg %s', async (code, error) => {
      repo.isEarliestActiveClaimantForCC.mockResolvedValue(true);
      reports.createReport.mockRejectedValue(pgError(code));
      await expect(create()).rejects.toThrow(error);
    });

    test('an empty draft update fails fast', async () => {
      await expect(
        service.updateReportDraft(REPORT_ID, RESPONDER_ID, {}),
      ).rejects.toThrow(BadRequestException);
      expect(reports.updateReportDraft).not.toHaveBeenCalled();
    });

    test('submit and update reject a report that is not editable', async () => {
      reports.submitReport.mockResolvedValue(false);
      reports.updateReportDraft.mockResolvedValue(null);
      await expect(
        service.submitReport(REPORT_ID, RESPONDER_ID),
      ).rejects.toThrow(ConflictException);
      await expect(
        service.updateReportDraft(REPORT_ID, RESPONDER_ID, { summary: 's' }),
      ).rejects.toThrow(ConflictException);
    });

    test('blank revision notes fail fast', async () => {
      await expect(
        service.requestReportRevision(REPORT_ID, 'admin', '  '),
      ).rejects.toThrow(BadRequestException);
      expect(reports.requestReportRevision).not.toHaveBeenCalled();
    });

    test.each([
      ['not_found', NotFoundException],
      ['forbidden', ForbiddenException],
      ['own_report', ForbiddenException],
      ['not_reviewable', ConflictException],
    ])('review %s', async (result, error) => {
      reports.approveReport.mockResolvedValue(result);
      await expect(service.approveReport(REPORT_ID, 'admin')).rejects.toThrow(
        error,
      );
    });

    const view = (role: Role, id: string, commandCenterId: string | null) =>
      service.getReport(REPORT_ID, { id, role, commandCenterId });

    test('report view permissions', async () => {
      reports.findReportById.mockResolvedValue({
        incident_id: INCIDENT_ID,
        assigned_reporter_id: 'owner',
        command_center_id: CC_ID,
      });
      repo.hasResponderAssignment.mockResolvedValue(false);
      await expect(view(Role.SUPER, 's', null)).resolves.toBeDefined();
      await expect(view(Role.ADMIN, 'a', CC_ID)).resolves.toBeDefined();
      await expect(view(Role.RESPONDER, 'owner', null)).resolves.toBeDefined();
      await expect(view(Role.ADMIN, 'a', 'other')).rejects.toThrow(
        ForbiddenException,
      );
      await expect(view(Role.RESPONDER, 'x', CC_ID)).rejects.toThrow(
        ForbiddenException,
      );
      await expect(view(Role.DRIVER, 'd', null)).rejects.toThrow(
        ForbiddenException,
      );
    });

    test('a missing report is 404', async () => {
      reports.findReportById.mockResolvedValue(null);
      await expect(view(Role.SUPER, 's', null)).rejects.toThrow(
        NotFoundException,
      );
    });

    test('responder lists are scoped to the responder', async () => {
      reports.findReportsPaginated.mockResolvedValue({ items: [], total: 0 });
      await service.listReports(
        { id: RESPONDER_ID, role: Role.RESPONDER, commandCenterId: CC_ID },
        {},
      );
      expect(reports.findReportsPaginated).toHaveBeenCalledWith(
        { responderId: RESPONDER_ID },
        expect.any(Object),
      );
    });

    test.each([Role.DRIVER, Role.ADMIN])(
      '%s without scope cannot list',
      async (role) => {
        await expect(
          service.listReports({ id: 'u', role, commandCenterId: null }, {}),
        ).rejects.toThrow(ForbiddenException);
        expect(reports.findReportsPaginated).not.toHaveBeenCalled();
      },
    );
  });

  describe('recordPeerResponse', () => {
    const respond = (status = PeerResponseStatus.EN_ROUTE, peer = 'peer') =>
      service.recordPeerResponse(INCIDENT_ID, peer, status);

    test('records and emits', async () => {
      repo.findActiveCommitmentElsewhere.mockResolvedValue(null);
      repo.recordPeerResponse.mockResolvedValue(true);
      await respond();
      expect(emitted(IncidentEvents.PEER_RESPONDED)).toHaveLength(1);
    });

    test('skips the commitment gate for ACKNOWLEDGED', async () => {
      repo.recordPeerResponse.mockResolvedValue(true);
      await respond(PeerResponseStatus.ACKNOWLEDGED);
      expect(repo.findActiveCommitmentElsewhere).not.toHaveBeenCalled();
    });

    test.each([
      [null, 'peer', NotFoundException],
      [incident(), DRIVER_ID, ForbiddenException],
      [
        incident({ status: IncidentStatus.RESOLVED }),
        'peer',
        ConflictException,
      ],
      [
        incident({ status: IncidentStatus.CANCELLED }),
        'peer',
        ConflictException,
      ],
    ])('fails fast (%#)', async (found, peer, error) => {
      repo.findIncidentById.mockResolvedValue(found);
      await expect(respond(PeerResponseStatus.EN_ROUTE, peer)).rejects.toThrow(
        error,
      );
      expect(repo.recordPeerResponse).not.toHaveBeenCalled();
    });

    test('rejects a peer committed elsewhere', async () => {
      repo.findActiveCommitmentElsewhere.mockResolvedValue('other');
      await expect(respond()).rejects.toThrow(ConflictException);
      expect(repo.recordPeerResponse).not.toHaveBeenCalled();
    });

    test('rejects a peer who was never notified', async () => {
      repo.findActiveCommitmentElsewhere.mockResolvedValue(null);
      repo.recordPeerResponse.mockResolvedValue(false);
      await expect(respond()).rejects.toThrow(ForbiddenException);
    });
  });
});

/* =====================================================================
 * INCIDENT CONTROLLER (role gates)
 * ===================================================================== */

describe('IncidentController', () => {
  let service: Record<string, AsyncMock>;
  let controller: IncidentController;

  beforeEach(() => {
    service = autoMock();
    controller = new IncidentController(service as never);
  });

  const source = (trigger_source: string) => ({ trigger_source }) as never;

  test.each([
    [Role.DRIVER, 'CENTER_MANUAL'],
    [Role.ADMIN, 'MANUAL_SOS'],
  ])('%s cannot create %s', async (role, trigger) => {
    await expect(controller.create(source(trigger), 'u', role)).rejects.toThrow(
      ForbiddenException,
    );
    expect(service.createIncident).not.toHaveBeenCalled();
  });

  test('a driver creates for themselves', async () => {
    await controller.create(source('MANUAL_SOS'), DRIVER_ID, Role.DRIVER);
    expect(service.createIncident).toHaveBeenCalledWith(
      expect.anything(),
      DRIVER_ID,
    );
  });

  test('a driver cannot cancel someone else’s incident', async () => {
    service.getIncident.mockResolvedValue({ driver_id: 'other' });
    await expect(
      controller.cancel({ incidentId: INCIDENT_ID }, DRIVER_ID, Role.DRIVER),
    ).rejects.toThrow(ForbiddenException);
    expect(service.cancelIncident).not.toHaveBeenCalled();
  });

  test('logs require a command center', async () => {
    await expect(controller.logs({}, Role.SUPER)).rejects.toThrow(
      BadRequestException,
    );
    await expect(controller.logs({}, Role.ADMIN)).rejects.toThrow(
      ForbiddenException,
    );
  });

  test('no current assignment is 404', async () => {
    service.getCurrentAssignment.mockResolvedValue(null);
    await expect(controller.getCurrentAssignment('r')).rejects.toThrow(
      NotFoundException,
    );
  });
});

/* =====================================================================
 * REPOSITORIES (branching and parameters; SQL runs in the int-spec)
 * ===================================================================== */

describe('Repositories', () => {
  beforeEach(() => {
    queryRowsMock.mockReset();
  });

  test.each([
    [3, 0, 'cap_reached', 2],
    [2, 1, 'claimed', 3],
    [0, 0, 'no_offer', 3],
  ])(
    'claim with %s active, %s updated is %s',
    async (active, rowCount, expected, queries) => {
      const client = {
        query: jest
          .fn<AsyncFn>()
          .mockResolvedValueOnce({})
          .mockResolvedValueOnce({ rows: [{ active }] })
          .mockResolvedValueOnce({ rowCount }),
      };
      const db = {
        withTransaction: (fn: (c: unknown) => unknown) => fn(client),
      };
      const repo = new IncidentRepository(db as never, {} as never);
      expect(await repo.claimIncident(INCIDENT_ID, RESPONDER_ID)).toBe(
        expected,
      );
      expect(client.query).toHaveBeenCalledTimes(queries);
    },
  );

  test('escalation passes the 600s stall threshold', async () => {
    queryRowsMock.mockResolvedValue([{ id: 'e1' }]);
    const repo = new IncidentRepository({} as never, {} as never);
    await repo.escalateIncident(
      INCIDENT_ID,
      CC_ID,
      EscalationReason.SLA_TIMEOUT,
      null,
    );
    expect(queryRowsMock.mock.calls[0][2]).toContain(600);
  });

  test('report summary is scoped to the responder', async () => {
    queryRowsMock.mockResolvedValue([]);
    const repo = new IncidentReportRepository({} as never);
    await repo.getReportSummary({ responderId: RESPONDER_ID });
    expect(queryRowsMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('incident_responder_assignment'),
      [RESPONDER_ID],
    );
  });
});

/* =====================================================================
 * DRIVER DETAIL MASKING (rich_data_audiences)
 * ===================================================================== */

describe('Driver detail masking', () => {
  /** Values that must never reach someone who is not allowed to see them. */
  const SECRETS = [
    'SECRET-MIDDLE',
    '+639990000001',
    'SECRET-BLOOD',
    'SECRET-PLATE',
    '1999-09-09',
    'SECRET-LICENSE',
    'SECRET-MEDICAL',
    'SECRET-CONTACT',
    'SECRET-PROVIDER',
    'SECRET-SERVICE-ID',
  ];

  const fullBrief = () =>
    ({
      user_id: DRIVER_ID,
      f_name: 'Juan',
      l_name: 'Cruz',
      avatar_url: 'a.jpg',
      vehicle_model: 'Click',
      vehicle_color: 'Black',
      m_name: SECRETS[0],
      m_number: SECRETS[1],
      blood_type: SECRETS[2],
      plate_number: SECRETS[3],
      date_of_birth: SECRETS[4],
      license_number: SECRETS[5],
      medical_conditions: SECRETS[6],
      emergency_contacts: [{ name: SECRETS[7] }],
      service_provider: SECRETS[8],
      service_id: SECRETS[9],
      years_riding: 7,
      visibility: 'full',
    }) as never as DriverBrief;

  const expectNoSecrets = (value: unknown) => {
    const text = JSON.stringify(value);
    for (const secret of SECRETS) expect(text).not.toContain(secret);
  };

  describe('canSeeDriverDetails', () => {
    const VIEWERS = {
      self: { isSelf: true },
      claimant: { isClaimant: true },
      admin: { isAdmin: true },
      peer: { isRespondingPeer: true },
      bystander: {},
    };

    test.each([
      [[], ['self']],
      [['responder'], ['self', 'claimant']],
      [['admin'], ['self', 'admin']],
      [['peer'], ['self', 'peer']],
      [
        ['responder', 'peer'],
        ['self', 'claimant', 'peer'],
      ],
      [
        ['admin', 'responder'],
        ['self', 'claimant', 'admin'],
      ],
      [['all'], ['self', 'claimant', 'admin', 'peer']],
      [['unknown'], ['self']],
    ])('audience %j allows exactly %j', (audiences, allowed) => {
      const actual = Object.entries(VIEWERS)
        .filter(([, viewer]) => canSeeDriverDetails(audiences, viewer))
        .map(([name]) => name);
      expect(actual.sort()).toEqual([...allowed].sort());
    });
  });

  describe('toIdentificationBrief', () => {
    test('keeps only what identifies the driver and vehicle', () => {
      const result = toIdentificationBrief(fullBrief());

      expect(result).toMatchObject({
        user_id: DRIVER_ID,
        f_name: 'Juan',
        l_name: 'Cruz',
        avatar_url: 'a.jpg',
        vehicle_model: 'Click',
        vehicle_color: 'Black',
        years_riding: null,
        visibility: 'minimal',
      });
      expectNoSecrets(result);
    });

    test('drops fields it does not know about', () => {
      const brief = { ...fullBrief(), home_address: 'SECRET-HOME' };
      expect(toIdentificationBrief(brief)).not.toHaveProperty('home_address');
    });

    test('does not mutate the source brief', () => {
      const brief = fullBrief();
      toIdentificationBrief(brief);
      expect(brief).toEqual(fullBrief());
    });
  });

  describe('gateway broadcasts', () => {
    type Sent = { name: string; payload: any };
    const PEOPLE = [
      { key: 'driver', id: DRIVER_ID, role: Role.DRIVER, cc: null },
      { key: 'claimant', id: 'r1', role: Role.RESPONDER, cc: CC_ID },
      { key: 'bystander', id: 'r2', role: Role.RESPONDER, cc: CC_ID },
      { key: 'peer', id: 'p1', role: Role.DRIVER, cc: null },
      { key: 'otherPeer', id: 'p2', role: Role.DRIVER, cc: null },
      { key: 'admin', id: 'a1', role: Role.ADMIN, cc: CC_ID },
      { key: 'otherAdmin', id: 'a2', role: Role.ADMIN, cc: 'other' },
      { key: 'super', id: 's1', role: Role.SUPER, cc: null },
    ];

    let inbox: Record<string, Sent[]>;
    let broadcast: jest.Mock;
    let findDriverViewPolicy: AsyncMock;
    let gateway: IncidentGateway;

    const event = (overrides: Record<string, unknown> = {}) =>
      ({
        incidentId: INCIDENT_ID,
        driverId: DRIVER_ID,
        claimedById: 'r1',
        claimants: [{ user_id: 'r1' }],
        peers: [{ user_id: 'p1' }],
        commandCenterId: CC_ID,
        driver: fullBrief(),
        ...overrides,
      }) as never;

    const policy = (audiences: string[], adminCenterIds = [CC_ID]) =>
      findDriverViewPolicy.mockResolvedValue({ audiences, adminCenterIds });

    const settle = async () => {
      for (let i = 0; i < 3; i++) await flush();
    };

    const fullRecipients = () =>
      Object.keys(inbox).filter((key) =>
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
        inbox[key].some((m) => m.payload.driver.visibility === 'full'),
      );

    beforeEach(() => {
      inbox = {};
      broadcast = jest.fn();
      findDriverViewPolicy = jest.fn<AsyncFn>();
      policy([]);
      const sockets = PEOPLE.map(({ key, id, role, cc }) => {
        inbox[key] = [];
        return {
          data: { user: { id, role, commandCenterId: cc } },
          emit: (name: string, payload: unknown) =>
            inbox[key].push({ name, payload }),
        };
      });
      const anonymous = { data: {}, emit: jest.fn() };
      gateway = new IncidentGateway(
        {} as never,
        {} as never,
        {
          findDriverViewPolicy,
        } as never,
      );
      (gateway as unknown as { server: unknown }).server = {
        to: () => ({ emit: broadcast }),
        in: () => ({
          fetchSockets: () => Promise.resolve([...sockets, anonymous]),
          socketsJoin: jest.fn(),
        }),
      };
    });

    test.each([
      [[], ['driver']],
      [['responder'], ['driver', 'claimant']],
      [['peer'], ['driver', 'peer']],
      [['admin'], ['driver', 'admin', 'super']],
      [['all'], ['driver', 'claimant', 'peer', 'admin', 'super']],
    ])('audience %j sends details to %j only', async (audiences, allowed) => {
      policy(audiences);
      gateway.onStatusChanged(event());
      await settle();

      expect(fullRecipients().sort()).toEqual([...allowed].sort());
      for (const { key } of PEOPLE) {
        expect(inbox[key]).toHaveLength(1);
        if (!allowed.includes(key)) expectNoSecrets(inbox[key]);
      }
      expect(broadcast).not.toHaveBeenCalled();
    });

    test.each([
      'onIncidentCreated',
      'onStatusChanged',
      'onThreatLevelChanged',
      'onVerified',
      'onEscalated',
      'onPeerResponded',
    ] as const)('%s masks the driver', async (handler) => {
      gateway[handler](event());
      await settle();

      expect(inbox.bystander).toHaveLength(1);
      expectNoSecrets(inbox.bystander);
      expect(broadcast).not.toHaveBeenCalled();
    });

    test('incident.peer_nearby masks the driver and keeps the distance', async () => {
      policy(['all']);
      gateway.onPeerNotified({
        incidentId: INCIDENT_ID,
        nearbyDrivers: [{ user_id: 'p2', distance_meters: 50 }] as never,
        incident: event({ peers: [] }),
      });
      await settle();

      // The fake returns every socket; p2 was notified but has not committed.
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      expect(inbox.otherPeer[0].payload.distanceMeters).toBe(50);
      expectNoSecrets(inbox.otherPeer);
    });

    test('an admin has no access before escalation', async () => {
      policy(['admin'], []);
      gateway.onStatusChanged(event());
      await settle();
      expect(fullRecipients().sort()).toEqual(['driver', 'super']);
    });

    test('fails closed when the preference cannot be read', async () => {
      findDriverViewPolicy.mockRejectedValue(new Error('db down'));
      gateway.onStatusChanged(event());
      await settle();

      expect(fullRecipients()).toEqual(['driver']);
      expectNoSecrets(inbox.claimant);
      expect(errorLog).toHaveBeenCalled();
    });

    test('keeps the order when the first lookup is slower', async () => {
      let release!: (value: unknown) => void;
      findDriverViewPolicy.mockReturnValueOnce(
        new Promise((resolve) => {
          release = resolve;
        }),
      );
      gateway.onStatusChanged(event());
      gateway.onVerified(event());
      await settle();
      expect(inbox.driver).toHaveLength(0);

      release({ audiences: [], adminCenterIds: [] });
      await settle();
      expect(inbox.driver.map((m) => m.name)).toEqual([
        IncidentEvents.STATUS_CHANGED,
        IncidentEvents.VERIFIED,
      ]);
    });

    test('broadcasts directly, with no lookup, when there is no driver', () => {
      gateway.onStatusChanged(event({ driver: null }));
      expect(broadcast).toHaveBeenCalled();
      expect(findDriverViewPolicy).not.toHaveBeenCalled();
    });
  });

  describe('repository', () => {
    const redis = { getMany: () => Promise.resolve(new Map()) };
    const repo = new IncidentRepository({} as never, redis as never);
    let audiences: string[];
    let activeClaimants: string[];

    beforeEach(() => {
      audiences = [];
      activeClaimants = [RESPONDER_ID];
      queryRowsMock.mockReset();
      queryRowsMock.mockImplementation((_db: unknown, sql: string) => {
        if (sql.includes('dp.blood_type')) {
          return Promise.resolve([
            { ...fullBrief(), rich_data_audiences: audiences },
          ]);
        }
        if (sql.includes('SELECT incident_id, responder_id')) {
          return Promise.resolve(
            activeClaimants.map((responder_id) => ({
              incident_id: INCIDENT_ID,
              responder_id,
            })),
          );
        }
        if (sql.includes('FROM incident i')) {
          return Promise.resolve([
            {
              id: INCIDENT_ID,
              driver_id: DRIVER_ID,
              claimed_by_id: null,
              lat: 14.6,
              lng: 121,
            },
          ]);
        }
        if (sql.includes('r_profile')) {
          return Promise.resolve([{ user_id: RESPONDER_ID }]);
        }
        return Promise.resolve([]);
      });
    });

    const current = async () =>
      (await repo.findCurrentAssignment(RESPONDER_ID))!.driver!;
    const history = async () =>
      (await repo.findAssignmentHistory(RESPONDER_ID, 10, 0))[0].driver!;

    test('a claimant in the audience gets the full brief', async () => {
      audiences = ['responder'];
      expect((await current()).plate_number).toBe('SECRET-PLATE');
      expect(await current()).not.toHaveProperty('rich_data_audiences');
      expect((await history()).visibility).toBe('full');
    });

    test('a claimant outside the audience gets identification only', async () => {
      audiences = ['peer'];
      expectNoSecrets(await current());
      expectNoSecrets(await history());
      expect((await current()).vehicle_model).toBe('Click');
    });

    test('a stood-down responder loses the details in history', async () => {
      audiences = ['all'];
      activeClaimants = [];
      expectNoSecrets(await history());
    });

    test('the view policy defaults to nobody', async () => {
      queryRowsMock.mockReset();
      queryRowsMock.mockResolvedValue([]);
      await expect(repo.findDriverViewPolicy(INCIDENT_ID)).resolves.toEqual({
        audiences: [],
        adminCenterIds: [],
      });
    });
  });
});
