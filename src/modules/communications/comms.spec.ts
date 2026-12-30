/**
 * Comms Module Unit Tests
 *
 * Covers:
 * - SlaSweeperService: orphaned + stalled-claim escalation
 * - PeerDispatchService: eligibility gate, spatial search, verification, persistence
 * - IncidentGateway: room routing, auth middleware, connection handling, rich payloads
 * - IncidentReportController: actor building and service delegation
 * - IncidentService: recordPeerResponse (commitment gate)
 *
 * Note: TrackingService is covered by incidents.spec.ts.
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
import type { CreateIncidentReportDto } from '../incidents/dto/create-incident-report.dto';
import type { UpdateReportDraftDto } from '../incidents/dto/report-draft.dto';
import type { SubmitIncidentReportDto } from '../incidents/dto/submit-incident-report.dto';
import type { ListIncidentReportsQueryDto } from '../incidents/dto/list-incident-report-query.dto';
import type { IncidentReportSummaryQueryDto } from '../incidents/dto/incident-report-summary.dto';
import type { NearbyUser } from '../redis/redis.service';
import type { IncidentRepository } from '../incidents/incidents.repository';

/* =====================================================================
 * MODULE MOCKS (hoisted above the imports at runtime)
 * ===================================================================== */

jest.mock('../incidents/utils/peer-help-policy.util', () => ({
  ...jest.requireActual<object>('../incidents/utils/peer-help-policy.util'),
  isPeerHelpEligible: jest.fn(),
}));

/* =====================================================================
 * SHARED TYPES & HELPERS
 * ===================================================================== */

type AsyncFn = (...args: any[]) => Promise<any>;
type AsyncMock = jest.Mock<AsyncFn>;

const eligibleMock = isPeerHelpEligible as unknown as jest.Mock<
  (...args: any[]) => boolean
>;

/** Waits for all pending promise callbacks (mocks resolve immediately). */
const flush = (): Promise<void> =>
  new Promise<void>((resolve) => setImmediate(resolve));

const INCIDENT_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const DRIVER_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const RESPONDER_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const CC_ID = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
const REPORT_ID = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';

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
  let incidents: { findActiveIncidentIdsForUser: AsyncMock };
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
    incidents = {
      findActiveIncidentIdsForUser: jest.fn<AsyncFn>().mockResolvedValue([]),
    };

    gateway = new IncidentGateway(
      jwt as unknown as JwtService,
      config as unknown as ConfigService,
      incidents as unknown as IncidentRepository,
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

    test('disconnects a socket that has no authenticated user', async () => {
      const socket = makeSocket();

      gateway.handleConnection(socket as unknown as Socket);
      await flush();

      expect(socket.disconnect).toHaveBeenCalledWith(true);
      expect(socket.join).not.toHaveBeenCalled();
    });

    test('joins the user, role and command center rooms', async () => {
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
      await flush();

      expect(socket.join).toHaveBeenCalledWith([
        Rooms.user(RESPONDER_ID),
        Rooms.role(Role.RESPONDER),
        Rooms.commandCenter(CC_ID),
      ]);
      expect(socket.disconnect).not.toHaveBeenCalled();
    });

    test('omits the command center room for users without one', async () => {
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
      await flush();

      expect(socket.join).toHaveBeenCalledWith([
        Rooms.user(DRIVER_ID),
        Rooms.role(Role.DRIVER),
      ]);
    });

    test('disconnects the socket when its token expires', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate'] });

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
      await flush();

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

    // Removed: "safety refusal beats the commitment gate" — migration 023
    // explicitly makes peer-help unrestricted (isPeerHelpEligible → true).
    // Integration suite confirms GUN/HAZARD peers can respond.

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
