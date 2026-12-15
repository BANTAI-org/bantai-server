/**
 * Incidents Module — Integration Tests
 *
 * Boots the real `IncidentModule` against the `.env.test` Postgres + Redis.
 *
 * Platform: this app runs on Fastify in prod. Boots with FastifyAdapter +
 * listen(0) so the Socket.IO gateway is up.
 *
 * Required globals (normally provided by AppModule):
 *   * ConfigModule.forRoot()       → ConfigService
 *   * EventEmitterModule.forRoot() → EventEmitter2
 *
 * ⚠️ Run `npm run migrate:up:test` before running this file — the
 * dispatch-wave radius constraint (1000..10000) depends on migration 011's
 * ALTER TABLE having been applied to the test DB.
 *
 * Run via:  npm run test:int incidents.int-spec.ts
 */

import { Test, TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { ConfigModule } from '@nestjs/config';
import { EventEmitter2, EventEmitterModule } from '@nestjs/event-emitter';

import { IncidentModule } from '../../../src/modules/incidents/incidents.module';
import { WaveDispatchService } from '../../../src/modules/wave-dispatch/wave-dispatch.service';
import { IncidentService } from '../../../src/modules/incidents/incidents.service';
import { IncidentRepository } from '../../../src/modules/incidents/incidents.repository';
import { DatabaseService } from '../../../src/database/database.service';
import { RedisService } from '../../../src/modules/redis/redis.service';
import type { DriverBrief } from '../../../src/modules/incidents/interfaces/driver-brief.interface';
import {
  IncidentEvents,
  type IncidentCreatedEvent,
  type IncidentStatusChangedEvent,
} from '../../../src/modules/incidents/events/incident-events';
import { TriggerSource } from '../../../src/modules/incidents/enums/trigger-source.enum';
import { ThreatCategory } from '../../../src/modules/incidents/enums/threat-category.enum';
import { ThreatType } from '../../../src/modules/incidents/enums/threat-type.enum';
import { ThreatLevel } from '../../../src/modules/incidents/enums/threat-level.enum';
import { IncidentSeverity } from '../../../src/modules/incidents/enums/incident-severity.enum';
import { IncidentStatus } from '../../../src/modules/incidents/enums/incident-status.enum';
import { ArrivalConfirmationMethod } from '../../../src/modules/incidents/enums/arrival-confirmation-method.enum';
import { IncidentOutcome } from '../../../src/modules/incidents/enums/incident-outcome.enum';
import { PeerResponseStatus } from '../../../src/modules/incidents/enums/peer-response-status.enum';
import type { CreateIncidentDto } from '../../../src/modules/incidents/dto/create-incident.dto';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const CC_ID = '11111111-1111-4111-8111-111111111111';
const DRIVER_ID = '22222222-2222-4222-8222-222222222222';
const PEER_DRIVER_ID = '33333333-3333-4333-8333-333333333333';
const RESPONDER_1_ID = '44444444-4444-4444-8444-444444444444';
const RESPONDER_2_ID = '55555555-5555-4555-8555-555555555555';
const ADMIN_ID = '66666666-6666-4666-8666-666666666666';
const SUPER_ID = '77777777-7777-4777-8777-777777777777';
const UNRELATED_DRIVER_ID = '99999999-9999-4999-8999-999999999999';

const INCIDENT_LOCATION = { latitude: 14.6, longitude: 121.0 };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const flush = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve));

async function waitFor<T>(
  fn: () => Promise<T | null | undefined | false>,
  opts: { timeoutMs?: number; intervalMs?: number; label?: string } = {},
): Promise<T> {
  const { timeoutMs = 5_000, intervalMs = 50, label = 'condition' } = opts;
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const result = await fn();
    if (result) return result;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

function captureOnce<T>(
  emitter: EventEmitter2,
  event: string,
  timeoutMs = 3_000,
): Promise<T> {
  return Promise.race([
    new Promise<T>((resolve) => emitter.once(event, (p: T) => resolve(p))),
    new Promise<never>((_, reject) =>
      setTimeout(
        () =>
          reject(
            new Error(`Event '${event}' did not fire within ${timeoutMs}ms`),
          ),
        timeoutMs,
      ),
    ),
  ]);
}

type TargetStatus =
  | 'DETECTED'
  | 'DISPATCHING'
  | 'CLAIMED'
  | 'EN_ROUTE'
  | 'ON_SCENE'
  | 'AWAITING_VERIFICATION'
  | 'ESCALATED';

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('Incidents Module (integration)', () => {
  let app: NestFastifyApplication | undefined;
  let moduleRef: TestingModule | undefined;

  let incidentService: IncidentService;
  let waveDispatch: WaveDispatchService;
  let repo: IncidentRepository;
  let db: DatabaseService;
  let redis: RedisService;
  let events: EventEmitter2;

  // --- lifecycle ---------------------------------------------------------

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, envFilePath: '.env.test' }),
        EventEmitterModule.forRoot(),
        IncidentModule,
      ],
    }).compile();

    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({ logger: false }),
    );
    await app.listen(0, '127.0.0.1');

    incidentService = moduleRef.get(IncidentService);
    waveDispatch = moduleRef.get(WaveDispatchService);
    repo = moduleRef.get(IncidentRepository);
    db = moduleRef.get(DatabaseService);
    redis = moduleRef.get(RedisService);
    events = moduleRef.get(EventEmitter2);

    await truncateIncidentTables();
    await seedFixtures();

    await resetResponderGps();
  });

  afterAll(async () => {
    try {
      if (redis) {
        await redis.remove(RESPONDER_1_ID, 'responder');
        await redis.remove(RESPONDER_2_ID, 'responder');
        await redis.remove(PEER_DRIVER_ID, 'driver');
        await redis.remove(DRIVER_ID, 'driver');
      }
    } catch {
      /* ignore */
    }
    try {
      if (db) {
        await truncateIncidentTables();
        await teardownFixtures();
      }
    } catch {
      /* ignore */
    }
    try {
      if (app) await app.close();
    } catch {
      /* ignore */
    }
  });

  beforeEach(async () => {
    if (db) await truncateIncidentTables();
    // 🚨 Reset GPS every test. Tests like `markArrived > farther than 30m`
    // intentionally move or remove a responder to exercise the distance gate.
    // Without this, every subsequent wave-1 dispatch silently skips them,
    // and `claimIncident(RESPONDER_1)` later fails with a misleading
    // "already claimed / offer no longer open" ConflictException.
    if (redis) await resetResponderGps();
  });

  afterEach(async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (waveDispatch) waveDispatch.onModuleDestroy();
    await flush();
  });

  // --- shared helpers ----------------------------------------------------

  async function resetResponderGps(): Promise<void> {
    await redis.update(RESPONDER_1_ID, 'responder', INCIDENT_LOCATION);
    await redis.update(RESPONDER_2_ID, 'responder', INCIDENT_LOCATION);
    await redis.update(PEER_DRIVER_ID, 'driver', INCIDENT_LOCATION);
    // The victim (DRIVER_ID) is physically at INCIDENT_LOCATION — that's
    // where they raised the incident from. Including them in the Redis geo
    // index mirrors production and lets the peer-dispatch victim-exclusion
    // regression tests actually exercise the filter.
    await redis.update(DRIVER_ID, 'driver', INCIDENT_LOCATION);
  }

  async function truncateIncidentTables(): Promise<void> {
    await db.query(
      `TRUNCATE
         incident_peer_response,
         incident_responder_assignment,
         incident_dispatch_wave,
         incident_escalation,
         incident_report,
         incident
       CASCADE`,
    );
  }

  async function seedFixtures(): Promise<void> {
    await db.query(`DELETE FROM user_account WHERE id = ANY($1::uuid[])`, [
      [
        DRIVER_ID,
        PEER_DRIVER_ID,
        RESPONDER_1_ID,
        RESPONDER_2_ID,
        ADMIN_ID,
        SUPER_ID,
      ],
    ]);
    await db.query(`DELETE FROM command_center WHERE id = $1`, [CC_ID]);

    await db.query(
      `INSERT INTO command_center (id, name, type, branch, location)
       VALUES ($1, 'Test Barangay', 'barangay', 'Main',
               ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography)`,
      [CC_ID, INCIDENT_LOCATION.longitude, INCIDENT_LOCATION.latitude],
    );

    await db.query(
      `INSERT INTO user_account
         (id, f_name, l_name, email, role, password_hash, account_status)
       VALUES ($1, 'John', 'Victim', 'victim.int@bantai.local',
               'driver', 'x', 'active')`,
      [DRIVER_ID],
    );
    await db.query(
      `INSERT INTO d_profile
         (user_id, service_provider, service_id, plate_number, blood_type,
          license_number, license_expires_at, years_riding,
          vehicle_model, vehicle_color, medical_conditions,
          data_sharing_consented_at, duty_status)
       VALUES ($1, 'angkas', 'angkas-12345', 'ABC 1234', 'O+',
               'A-MT', CURRENT_DATE + INTERVAL '2 years', 3,
               'Honda Click', 'Black', 'None',
               now(), 'on_duty')`,
      [DRIVER_ID],
    );

    await db.query(
      `INSERT INTO user_account
         (id, f_name, l_name, email, role, password_hash, account_status)
       VALUES ($1, 'Pat', 'Peer', 'peer.int@bantai.local',
               'driver', 'x', 'active')`,
      [PEER_DRIVER_ID],
    );
    await db.query(
      `INSERT INTO d_profile
         (user_id, service_provider, service_id, plate_number, blood_type,
          license_number, license_expires_at, years_riding,
          vehicle_model, vehicle_color, medical_conditions,
          data_sharing_consented_at, duty_status)
       VALUES ($1, 'joyride', 'joyride-67890', 'XYZ 9876', 'A+',
               'A-MT', CURRENT_DATE + INTERVAL '2 years', 2,
               'Yamaha NMAX', 'White', 'None',
               now(), 'on_duty')`,
      [PEER_DRIVER_ID],
    );

    await db.query(
      `INSERT INTO user_account
         (id, f_name, l_name, email, role, command_center_id,
          password_hash, account_status)
       VALUES
         ($1, 'Alice', 'Responder', 'alice.int@bantai.local',
          'responder', $3, 'x', 'active'),
         ($2, 'Bob', 'Responder', 'bob.int@bantai.local',
          'responder', $3, 'x', 'active')`,
      [RESPONDER_1_ID, RESPONDER_2_ID, CC_ID],
    );
    await db.query(
      `INSERT INTO r_profile (user_id, agency, availability, call_sign, rank)
       VALUES ($1, 'police', 'on_duty', 'PCPT-1', 'PCPT')`,
      [RESPONDER_1_ID],
    );
    await db.query(
      `INSERT INTO r_profile (user_id, agency, availability)
       VALUES ($1, 'barangay_tanod', 'on_duty')`,
      [RESPONDER_2_ID],
    );

    await db.query(
      `INSERT INTO user_account
         (id, f_name, l_name, email, role, command_center_id,
          password_hash, account_status)
       VALUES
         ($1, 'Admin', 'One', 'admin.int@bantai.local',
          'admin', $3, 'x', 'active'),
         ($2, 'Super', 'One', 'super.int@bantai.local',
          'super', NULL, 'x', 'active')`,
      [ADMIN_ID, SUPER_ID, CC_ID],
    );
  }

  async function teardownFixtures(): Promise<void> {
    await db.query(`DELETE FROM user_account WHERE id = ANY($1::uuid[])`, [
      [
        DRIVER_ID,
        PEER_DRIVER_ID,
        RESPONDER_1_ID,
        RESPONDER_2_ID,
        ADMIN_ID,
        SUPER_ID,
      ],
    ]);
    await db.query(`DELETE FROM command_center WHERE id = $1`, [CC_ID]);
  }

  const baseIncidentDto: CreateIncidentDto = {
    trigger_source: TriggerSource.MANUAL_SOS,
    threat_type: ThreatType.COLLISION,
    threat_category: ThreatCategory.ASSIST,
    severity: IncidentSeverity.MINOR,
    location: INCIDENT_LOCATION,
    evidence: [],
  };

  /**
   * Waits for RESPONDER_1's OFFERED row specifically. If Wave 1 skipped
   * RESPONDER_1 (e.g. stale GPS from a prior test), this fails fast with a
   * precise timeout instead of a misleading "already claimed" conflict when
   * a later step tries to `claimIncident(RESPONDER_1)`.
   */
  async function createAndWaitForWave1(
    dto: CreateIncidentDto = baseIncidentDto,
  ): Promise<string> {
    const id = await incidentService.createIncident(dto, DRIVER_ID);
    await waitFor(
      async () => {
        const r = await db.query<{ c: string }>(
          `SELECT COUNT(*)::text AS c
             FROM incident_responder_assignment
            WHERE incident_id = $1
              AND responder_id = $2
              AND status = 'OFFERED'`,
          [id, RESPONDER_1_ID],
        );
        return Number(r.rows[0]?.c ?? 0) > 0;
      },
      { label: `wave-1 OFFERED for RESPONDER_1 on incident ${id}` },
    );
    return id;
  }

  async function insertRawIncident(
    opts: {
      threat_category?: 'ASSIST' | 'DE_ESCALATABLE' | 'HAZARD';
      threat_type?: string;
      threat_level?: 'ACTIVE_THREAT' | 'DE_ESCALATED' | 'CLEAR';
      severity?: string;
      targetStatus?: TargetStatus;
      claimed_by_id?: string;
      verified?: boolean;
    } = {},
  ): Promise<string> {
    const threat_category = opts.threat_category ?? 'ASSIST';
    const threat_type =
      opts.threat_type ?? (threat_category === 'HAZARD' ? 'GUN' : 'COLLISION');
    const threat_level =
      opts.threat_level ??
      (threat_category === 'ASSIST' ? 'CLEAR' : 'ACTIVE_THREAT');
    const severity = opts.severity ?? 'MINOR';
    const target = opts.targetStatus ?? 'DETECTED';
    const claimed_by_id = opts.claimed_by_id ?? RESPONDER_1_ID;

    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO incident (
         driver_id, location, trigger_source, threat_type, threat_category,
         threat_level, severity, status, outcome
       ) VALUES (
         $1, ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography,
         'MANUAL_SOS', $4, $5, $6, $7, 'DETECTED', 'unresolved'
       ) RETURNING id`,
      [
        DRIVER_ID,
        INCIDENT_LOCATION.longitude,
        INCIDENT_LOCATION.latitude,
        threat_type,
        threat_category,
        threat_level,
        severity,
      ],
    );
    const id = rows[0].id;

    if (target === 'DETECTED') return id;

    await db.query(`UPDATE incident SET status='DISPATCHING' WHERE id=$1`, [
      id,
    ]);
    if (target === 'DISPATCHING') return id;

    await db.query(
      `UPDATE incident
          SET status='CLAIMED', claimed_by_id=$2, claimed_at=now()
        WHERE id=$1`,
      [id, claimed_by_id],
    );
    if (target === 'CLAIMED') return id;

    await db.query(`UPDATE incident SET status='EN_ROUTE' WHERE id=$1`, [id]);
    if (target === 'EN_ROUTE') return id;

    await db.query(`UPDATE incident SET status='ON_SCENE' WHERE id=$1`, [id]);

    if (opts.verified) {
      const verifier =
        claimed_by_id === RESPONDER_1_ID ? RESPONDER_2_ID : RESPONDER_1_ID;
      await db.query(
        `UPDATE incident SET verified_by_id=$2, verified_at=now() WHERE id=$1`,
        [id, verifier],
      );
    }

    if (target === 'ON_SCENE') return id;

    await db.query(
      `UPDATE incident SET status='AWAITING_VERIFICATION' WHERE id=$1`,
      [id],
    );
    if (target === 'AWAITING_VERIFICATION') return id;

    await db.query(`UPDATE incident SET status='ESCALATED' WHERE id=$1`, [id]);
    return id;
  }

  // =======================================================================
  // Section 1 — createIncident: service business rules
  // =======================================================================

  describe('createIncident — service business rules', () => {
    test('persists DETECTED incident with raw fields', async () => {
      const id = await incidentService.createIncident(
        baseIncidentDto,
        DRIVER_ID,
      );
      const incident = await repo.findIncidentById(id);
      expect(incident).toMatchObject({
        id,
        driver_id: DRIVER_ID,
        status: IncidentStatus.DETECTED,
        trigger_source: TriggerSource.MANUAL_SOS,
        threat_category: ThreatCategory.ASSIST,
        threat_type: ThreatType.COLLISION,
        severity: IncidentSeverity.MINOR,
        threat_level: ThreatLevel.CLEAR,
      });
    });

    test('non-ASSIST incidents default threat_level to ACTIVE_THREAT', async () => {
      const dto = {
        ...baseIncidentDto,
        threat_category: ThreatCategory.DE_ESCALATABLE,
        threat_type: ThreatType.CONFRONTATION,
      };
      const id = await incidentService.createIncident(dto, DRIVER_ID);
      expect((await repo.findIncidentById(id))?.threat_level).toBe(
        ThreatLevel.ACTIVE_THREAT,
      );
    });

    test('rejects GUN threat_type unless threat_category is HAZARD', async () => {
      await expect(
        incidentService.createIncident(
          {
            ...baseIncidentDto,
            threat_type: ThreatType.GUN,
            threat_category: ThreatCategory.ASSIST,
          },
          DRIVER_ID,
        ),
      ).rejects.toThrow(/GUN and BLADE/);
    });

    test('rejects BLADE threat_type unless threat_category is HAZARD', async () => {
      await expect(
        incidentService.createIncident(
          {
            ...baseIncidentDto,
            threat_type: ThreatType.BLADE,
            threat_category: ThreatCategory.DE_ESCALATABLE,
          },
          DRIVER_ID,
        ),
      ).rejects.toThrow(/GUN and BLADE/);
    });

    test('rejects CONFRONTATION threat_type with ASSIST category', async () => {
      await expect(
        incidentService.createIncident(
          {
            ...baseIncidentDto,
            threat_type: ThreatType.CONFRONTATION,
            threat_category: ThreatCategory.ASSIST,
          },
          DRIVER_ID,
        ),
      ).rejects.toThrow(/CONFRONTATION/);
    });

    test('rejects EDGE_AI trigger without confidence_level', async () => {
      const dto = {
        ...baseIncidentDto,
        trigger_source: TriggerSource.EDGE_AI,
        confidence_level: null,
      } as unknown as CreateIncidentDto;
      await expect(
        incidentService.createIncident(dto, DRIVER_ID),
      ).rejects.toThrow(/confidence_level/);
    });

    test('rejects non-CENTER_MANUAL incident with null driver', async () => {
      await expect(
        incidentService.createIncident(baseIncidentDto, null),
      ).rejects.toThrow(/which rider/);
    });

    test('emits incident.created with the full rich driver payload', async () => {
      const captured = captureOnce<IncidentCreatedEvent>(
        events,
        IncidentEvents.CREATED,
      );
      await incidentService.createIncident(baseIncidentDto, DRIVER_ID);
      const event = await captured;

      const driver = event.driver as DriverBrief;
      expect(driver).toMatchObject({
        user_id: DRIVER_ID,
        f_name: 'John',
        visibility: 'full',
        service_provider: 'angkas',
        plate_number: 'ABC 1234',
        blood_type: 'O+',
      });
      expect(event.claimedById).toBeNull();
      expect(event.responder).toBeNull();
      expect(event.peers).toEqual([]);
    });
  });

  // =======================================================================
  // Section 2 — createIncident: DB-level constraints
  // =======================================================================

  describe('createIncident — DB constraints', () => {
    test('rejects INSERT with a status outside DETECTED/DISPATCHING', async () => {
      await expect(
        db.query(
          `INSERT INTO incident (
             driver_id, location, trigger_source, threat_type, threat_category,
             threat_level, severity, status, outcome
           ) VALUES (
             $1, ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography,
             'MANUAL_SOS', 'COLLISION', 'ASSIST', 'CLEAR', 'MINOR',
             'RESOLVED', 'confirmed'
           )`,
          [DRIVER_ID, INCIDENT_LOCATION.longitude, INCIDENT_LOCATION.latitude],
        ),
      ).rejects.toThrow(/incident must be created in/);
    });

    test('rejects GUN + ASSIST at the DB level', async () => {
      await expect(
        db.query(
          `INSERT INTO incident (
             driver_id, location, trigger_source, threat_type, threat_category,
             threat_level, severity
           ) VALUES (
             $1, ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography,
             'MANUAL_SOS', 'GUN', 'ASSIST', 'ACTIVE_THREAT', 'MINOR'
           )`,
          [DRIVER_ID, INCIDENT_LOCATION.longitude, INCIDENT_LOCATION.latitude],
        ),
      ).rejects.toThrow(/chck_incident_weapon_is_hazard/);
    });

    test('rejects CONFRONTATION + ASSIST at the DB level', async () => {
      await expect(
        db.query(
          `INSERT INTO incident (
             driver_id, location, trigger_source, threat_type, threat_category,
             threat_level, severity
           ) VALUES (
             $1, ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography,
             'MANUAL_SOS', 'CONFRONTATION', 'ASSIST', 'CLEAR', 'MINOR'
           )`,
          [DRIVER_ID, INCIDENT_LOCATION.longitude, INCIDENT_LOCATION.latitude],
        ),
      ).rejects.toThrow(/chck_incident_confrontation_not_assist/);
    });

    test('rejects EDGE_AI without confidence_level at the DB level', async () => {
      await expect(
        db.query(
          `INSERT INTO incident (
             driver_id, location, trigger_source, threat_type, threat_category,
             threat_level, severity, confidence_level
           ) VALUES (
             $1, ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography,
             'EDGE_AI', 'COLLISION', 'ASSIST', 'CLEAR', 'MINOR', NULL
           )`,
          [DRIVER_ID, INCIDENT_LOCATION.longitude, INCIDENT_LOCATION.latitude],
        ),
      ).rejects.toThrow(/chck_incident_edge_ai_confidence/);
    });

    test('rejects confidence_level out of [0, 1]', async () => {
      await expect(
        db.query(
          `INSERT INTO incident (
             driver_id, location, trigger_source, threat_type, threat_category,
             threat_level, severity, confidence_level
           ) VALUES (
             $1, ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography,
             'EDGE_AI', 'COLLISION', 'ASSIST', 'CLEAR', 'MINOR', 1.5
           )`,
          [DRIVER_ID, INCIDENT_LOCATION.longitude, INCIDENT_LOCATION.latitude],
        ),
      ).rejects.toThrow(/chck_incident_confidence_range/);
    });

    test('rejects MANUAL_SOS without driver_id', async () => {
      await expect(
        db.query(
          `INSERT INTO incident (
             location, trigger_source, threat_type, threat_category,
             threat_level, severity
           ) VALUES (
             ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography,
             'MANUAL_SOS', 'COLLISION', 'ASSIST', 'CLEAR', 'MINOR'
           )`,
          [INCIDENT_LOCATION.longitude, INCIDENT_LOCATION.latitude],
        ),
      ).rejects.toThrow(/chck_incident_driver_required/);
    });

    test('accepts CENTER_MANUAL without driver_id', async () => {
      const result = await db.query<{ id: string }>(
        `INSERT INTO incident (
           location, trigger_source, threat_type, threat_category,
           threat_level, severity
         ) VALUES (
           ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography,
           'CENTER_MANUAL', 'COLLISION', 'ASSIST', 'CLEAR', 'MINOR'
         ) RETURNING id`,
        [INCIDENT_LOCATION.longitude, INCIDENT_LOCATION.latitude],
      );
      expect(result.rows[0]?.id).toBeDefined();
    });

    test('rejects evidence with an object missing both key and url', async () => {
      await expect(
        db.query(
          `INSERT INTO incident (
             driver_id, location, trigger_source, threat_type, threat_category,
             threat_level, severity, evidence
           ) VALUES (
             $1, ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography,
             'MANUAL_SOS', 'COLLISION', 'ASSIST', 'CLEAR', 'MINOR',
             '[{}]'::jsonb
           )`,
          [DRIVER_ID, INCIDENT_LOCATION.longitude, INCIDENT_LOCATION.latitude],
        ),
      ).rejects.toThrow(/chck_incident_evidence_valid/);
    });

    test('rejects evidence with a blank key', async () => {
      await expect(
        db.query(
          `INSERT INTO incident (
             driver_id, location, trigger_source, threat_type, threat_category,
             threat_level, severity, evidence
           ) VALUES (
             $1, ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography,
             'MANUAL_SOS', 'COLLISION', 'ASSIST', 'CLEAR', 'MINOR',
             '[{"key": ""}]'::jsonb
           )`,
          [DRIVER_ID, INCIDENT_LOCATION.longitude, INCIDENT_LOCATION.latitude],
        ),
      ).rejects.toThrow(/chck_incident_evidence_valid/);
    });

    test('accepts evidence with a valid key and/or url', async () => {
      const result = await db.query<{ id: string }>(
        `INSERT INTO incident (
           driver_id, location, trigger_source, threat_type, threat_category,
           threat_level, severity, evidence
         ) VALUES (
           $1, ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography,
           'MANUAL_SOS', 'COLLISION', 'ASSIST', 'CLEAR', 'MINOR',
           '[{"key": "incidents/x/front.mp4"}, {"url": "https://x/y.jpg"}]'::jsonb
         ) RETURNING id`,
        [DRIVER_ID, INCIDENT_LOCATION.longitude, INCIDENT_LOCATION.latitude],
      );
      expect(result.rows[0]?.id).toBeDefined();
    });
  });

  // =======================================================================
  // Section 3 — lifecycle guard: legal vs illegal transitions
  // =======================================================================

  describe('lifecycle guard — transitions', () => {
    test('rejects RESOLVED → any transition', async () => {
      const id = await insertRawIncident({ targetStatus: 'ON_SCENE' });
      await db.query(
        `UPDATE incident SET status='RESOLVED', outcome='confirmed', resolved_by_id=$2 WHERE id=$1`,
        [id, RESPONDER_1_ID],
      );

      await expect(
        db.query(`UPDATE incident SET status='CLAIMED' WHERE id=$1`, [id]),
      ).rejects.toThrow(/illegal incident status transition RESOLVED/);
    });

    test('rejects DISPATCHING → EN_ROUTE (must claim first)', async () => {
      const id = await insertRawIncident({ targetStatus: 'DISPATCHING' });
      await expect(
        db.query(`UPDATE incident SET status='EN_ROUTE' WHERE id=$1`, [id]),
      ).rejects.toThrow(
        /illegal incident status transition DISPATCHING -> EN_ROUTE/,
      );
    });

    test('rejects DETECTED → RESOLVED (must go through the lifecycle)', async () => {
      const id = await insertRawIncident();
      await expect(
        db.query(
          `UPDATE incident SET status='RESOLVED', outcome='confirmed', resolved_by_id=$2 WHERE id=$1`,
          [id, RESPONDER_1_ID],
        ),
      ).rejects.toThrow(/illegal incident status transition DETECTED/);
    });

    test('auto-stamps on_scene_at when transitioning to ON_SCENE', async () => {
      const id = await insertRawIncident({ targetStatus: 'EN_ROUTE' });
      expect((await repo.findIncidentById(id))?.on_scene_at).toBeNull();

      await db.query(`UPDATE incident SET status='ON_SCENE' WHERE id=$1`, [id]);
      expect((await repo.findIncidentById(id))?.on_scene_at).toBeInstanceOf(
        Date,
      );
    });

    test('auto-stamps resolved_at on RESOLVED', async () => {
      const id = await insertRawIncident({ targetStatus: 'ON_SCENE' });
      await db.query(
        `UPDATE incident SET status='RESOLVED', outcome='confirmed', resolved_by_id=$2 WHERE id=$1`,
        [id, RESPONDER_1_ID],
      );
      expect((await repo.findIncidentById(id))?.resolved_at).toBeInstanceOf(
        Date,
      );
    });

    test('rejects UPDATE to CLAIMED without claimed_by_id', async () => {
      const id = await insertRawIncident({ targetStatus: 'DISPATCHING' });
      await expect(
        db.query(`UPDATE incident SET status='CLAIMED' WHERE id=$1`, [id]),
      ).rejects.toThrow(/chck_incident_claim_consistency/);
    });

    test('CLAIMED → DISPATCHING releases the claim and clears stamps', async () => {
      // The lifecycle guard intentionally nulls claimed_by_id / claimed_at /
      // on_scene_at when the status goes back to DISPATCHING — that's the
      // release-and-re-wave path that `standDown()` relies on.
      const id = await insertRawIncident({ targetStatus: 'CLAIMED' });

      const before = await repo.findIncidentById(id);
      expect(before?.claimed_by_id).toBe(RESPONDER_1_ID);
      expect(before?.claimed_at).toBeInstanceOf(Date);

      await db.query(`UPDATE incident SET status='DISPATCHING' WHERE id=$1`, [
        id,
      ]);

      const after = await repo.findIncidentById(id);
      expect(after?.status).toBe(IncidentStatus.DISPATCHING);
      expect(after?.claimed_by_id).toBeNull();
      expect(after?.claimed_at).toBeNull();
      expect(after?.on_scene_at).toBeNull();
    });
  });

  // =======================================================================
  // Section 4 — DB triggers
  // =======================================================================

  describe('DB triggers', () => {
    test('promotes DETECTED → DISPATCHING on first dispatch-wave insert', async () => {
      const id = await insertRawIncident();
      expect((await repo.findIncidentById(id))?.status).toBe(
        IncidentStatus.DETECTED,
      );

      await db.query(
        `INSERT INTO incident_dispatch_wave (incident_id, wave_number, radius_meters)
         VALUES ($1, 1, 1000)`,
        [id],
      );

      expect((await repo.findIncidentById(id))?.status).toBe(
        IncidentStatus.DISPATCHING,
      );
    });

    test('assignment CLAIMED → incident.claimed_by_id + status', async () => {
      const id = await createAndWaitForWave1();
      await db.query(
        `UPDATE incident_responder_assignment
            SET status='CLAIMED'
          WHERE incident_id=$1 AND responder_id=$2`,
        [id, RESPONDER_1_ID],
      );

      const inc = await repo.findIncidentById(id);
      expect(inc?.status).toBe(IncidentStatus.CLAIMED);
      expect(inc?.claimed_by_id).toBe(RESPONDER_1_ID);
    });

    test('assignment STOOD_DOWN from CLAIMED → incident back to DISPATCHING', async () => {
      const id = await createAndWaitForWave1();
      await db.query(
        `UPDATE incident_responder_assignment
            SET status='CLAIMED'
          WHERE incident_id=$1 AND responder_id=$2`,
        [id, RESPONDER_1_ID],
      );
      await db.query(
        `UPDATE incident_responder_assignment
            SET status='STOOD_DOWN'
          WHERE incident_id=$1 AND responder_id=$2`,
        [id, RESPONDER_1_ID],
      );
      expect((await repo.findIncidentById(id))?.status).toBe(
        IncidentStatus.DISPATCHING,
      );
    });

    test('rejects second CLAIMED assignment (uq_ira_one_active_claim)', async () => {
      const id = await createAndWaitForWave1();
      await db.query(
        `UPDATE incident_responder_assignment
            SET status='CLAIMED'
          WHERE incident_id=$1 AND responder_id=$2`,
        [id, RESPONDER_1_ID],
      );

      await expect(
        db.query(
          `UPDATE incident_responder_assignment
              SET status='CLAIMED'
            WHERE incident_id=$1 AND responder_id=$2`,
          [id, RESPONDER_2_ID],
        ),
      ).rejects.toThrow(/uq_ira_one_active_claim/);
    });

    test('rejects dispatch-wave radius below 1000', async () => {
      const id = await insertRawIncident();
      await expect(
        db.query(
          `INSERT INTO incident_dispatch_wave (incident_id, wave_number, radius_meters)
           VALUES ($1, 1, 500)`,
          [id],
        ),
      ).rejects.toThrow(/chck_wave_radius_range/);
    });

    test('rejects dispatch-wave radius above 10000', async () => {
      const id = await insertRawIncident();
      await expect(
        db.query(
          `INSERT INTO incident_dispatch_wave (incident_id, wave_number, radius_meters)
           VALUES ($1, 1, 15000)`,
          [id],
        ),
      ).rejects.toThrow(/chck_wave_radius_range/);
    });

    test('accepts dispatch-wave radius of 10000 (upper bound)', async () => {
      // Preflight: the test DB must have migration 011 applied (constraint
      // widened from 1000..3000 to 1000..10000). If this fails, run
      // `npm run migrate:up:test` first.
      const { rows: constraintRows } = await db.query<{ def: string }>(
        `SELECT pg_get_constraintdef(c.oid) AS def
           FROM pg_constraint c
          WHERE c.conname = 'chck_wave_radius_range'`,
      );
      expect(constraintRows[0]?.def).toMatch(/10000/);

      const id = await insertRawIncident();
      const result = await db.query<{ id: string }>(
        `INSERT INTO incident_dispatch_wave (incident_id, wave_number, radius_meters)
         VALUES ($1, 1, 10000) RETURNING id`,
        [id],
      );
      expect(result.rows[0]?.id).toBeDefined();
    });

    test('createDispatchWave increments wave_number per call', async () => {
      const id = await insertRawIncident({ targetStatus: 'DISPATCHING' });

      const w1 = await repo.createDispatchWave(id, 1000);
      const w2 = await repo.createDispatchWave(id, 4000);
      const w3 = await repo.createDispatchWave(id, 10000);

      expect(w1).not.toBe(w2);
      expect(w2).not.toBe(w3);

      const rows = await db.query<{
        wave_number: number;
        radius_meters: number;
      }>(
        `SELECT wave_number, radius_meters
           FROM incident_dispatch_wave
          WHERE incident_id = $1
          ORDER BY wave_number ASC`,
        [id],
      );
      expect(rows.rows.map((r) => r.wave_number)).toEqual([1, 2, 3]);
      expect(rows.rows.map((r) => r.radius_meters)).toEqual([
        1000, 4000, 10000,
      ]);
    });
  });

  // =======================================================================
  // Section 5 — resolve safety gate (DB)
  // =======================================================================

  describe('resolve — safety gate (DB)', () => {
    test('rejects resolve of HAZARD incident without verification', async () => {
      const id = await insertRawIncident({
        threat_category: 'HAZARD',
        targetStatus: 'ON_SCENE',
      });
      await expect(
        db.query(
          `UPDATE incident SET status='RESOLVED', outcome='confirmed', resolved_by_id=$2 WHERE id=$1`,
          [id, RESPONDER_1_ID],
        ),
      ).rejects.toThrow(/chck_incident_resolution_safety_gate/);
    });

    test('rejects resolve of DE_ESCALATABLE + ACTIVE_THREAT without verification', async () => {
      const id = await insertRawIncident({
        threat_category: 'DE_ESCALATABLE',
        threat_level: 'ACTIVE_THREAT',
        targetStatus: 'ON_SCENE',
      });
      await expect(
        db.query(
          `UPDATE incident SET status='RESOLVED', outcome='confirmed', resolved_by_id=$2 WHERE id=$1`,
          [id, RESPONDER_1_ID],
        ),
      ).rejects.toThrow(/chck_incident_resolution_safety_gate/);
    });

    test('allows resolve of ASSIST without verification', async () => {
      const id = await insertRawIncident({ targetStatus: 'ON_SCENE' });
      const result = await db.query(
        `UPDATE incident SET status='RESOLVED', outcome='confirmed', resolved_by_id=$2 WHERE id=$1`,
        [id, RESPONDER_1_ID],
      );
      expect(result.rowCount).toBe(1);
    });

    test('allows resolve of DE_ESCALATABLE + DE_ESCALATED without verification', async () => {
      const id = await insertRawIncident({
        threat_category: 'DE_ESCALATABLE',
        threat_level: 'DE_ESCALATED',
        targetStatus: 'ON_SCENE',
      });
      const result = await db.query(
        `UPDATE incident SET status='RESOLVED', outcome='confirmed', resolved_by_id=$2 WHERE id=$1`,
        [id, RESPONDER_1_ID],
      );
      expect(result.rowCount).toBe(1);
    });

    test('allows resolve of HAZARD once verified', async () => {
      const id = await insertRawIncident({
        threat_category: 'HAZARD',
        targetStatus: 'ON_SCENE',
        verified: true,
      });
      const result = await db.query(
        `UPDATE incident SET status='RESOLVED', outcome='confirmed', resolved_by_id=$2 WHERE id=$1`,
        [id, RESPONDER_1_ID],
      );
      expect(result.rowCount).toBe(1);
    });

    test('rejects resolve with outcome=unresolved', async () => {
      const id = await insertRawIncident({ targetStatus: 'ON_SCENE' });
      await expect(
        db.query(
          `UPDATE incident SET status='RESOLVED', outcome='unresolved', resolved_by_id=$2 WHERE id=$1`,
          [id, RESPONDER_1_ID],
        ),
      ).rejects.toThrow(/chck_incident_resolved_has_outcome/);
    });

    test('rejects verification where verifier == claimant', async () => {
      const id = await insertRawIncident({
        threat_category: 'HAZARD',
        targetStatus: 'ON_SCENE',
        claimed_by_id: RESPONDER_1_ID,
      });
      await expect(
        db.query(
          `UPDATE incident SET verified_by_id=$2, verified_at=now() WHERE id=$1`,
          [id, RESPONDER_1_ID],
        ),
      ).rejects.toThrow(/chck_incident_verifier_not_claimant/);
    });

    test('rejects UPDATE with verified_at but no verified_by_id', async () => {
      const id = await insertRawIncident({
        threat_category: 'HAZARD',
        targetStatus: 'ON_SCENE',
      });
      await expect(
        db.query(`UPDATE incident SET verified_at=now() WHERE id=$1`, [id]),
      ).rejects.toThrow(/chck_incident_verification_pair/);
    });
  });

  // =======================================================================
  // Section 6 — claim
  // =======================================================================

  describe('claimIncident', () => {
    test('transitions to CLAIMED and stamps claimed_by_id + claimed_at', async () => {
      const id = await createAndWaitForWave1();
      await incidentService.claimIncident(id, RESPONDER_1_ID);

      const incident = await repo.findIncidentById(id);
      expect(incident).toMatchObject({
        status: IncidentStatus.CLAIMED,
        claimed_by_id: RESPONDER_1_ID,
      });
      expect(incident?.claimed_at).toBeInstanceOf(Date);
    });

    test('emits incident.status_changed with the rich responder payload', async () => {
      const id = await createAndWaitForWave1();

      const captured = captureOnce<IncidentStatusChangedEvent>(
        events,
        IncidentEvents.STATUS_CHANGED,
      );

      await incidentService.claimIncident(id, RESPONDER_1_ID);
      const event = await captured;

      expect(event.status).toBe(IncidentStatus.CLAIMED);
      expect(event.claimedById).toBe(RESPONDER_1_ID);
      expect(event.responder).not.toBeNull();
      expect(event.responder?.user_id).toBe(RESPONDER_1_ID);
      expect(event.responder?.agency).toBe('police');
      expect(event.driver?.visibility).toBe('full');
      expect(event.driver?.plate_number).toBe('ABC 1234');
    });

    test('voids other offers as LOST_RACE', async () => {
      const id = await createAndWaitForWave1();
      await incidentService.claimIncident(id, RESPONDER_1_ID);

      const [loser] = await db
        .query<{ status: string }>(
          `SELECT status FROM incident_responder_assignment
            WHERE incident_id=$1 AND responder_id=$2`,
          [id, RESPONDER_2_ID],
        )
        .then((r) => r.rows);
      expect(loser?.status).toBe('LOST_RACE');
    });

    test('concurrent claims — exactly one responder wins', async () => {
      const id = await createAndWaitForWave1();

      const results = await Promise.allSettled([
        incidentService.claimIncident(id, RESPONDER_1_ID),
        incidentService.claimIncident(id, RESPONDER_2_ID),
      ]);

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);

      const incident = await repo.findIncidentById(id);
      expect([RESPONDER_1_ID, RESPONDER_2_ID]).toContain(
        incident?.claimed_by_id,
      );
    });

    test('cannot claim an already-claimed incident', async () => {
      const id = await createAndWaitForWave1();
      await incidentService.claimIncident(id, RESPONDER_1_ID);

      await expect(
        incidentService.claimIncident(id, RESPONDER_2_ID),
      ).rejects.toThrow(/already claimed|no longer open/);
    });

    test('cannot claim an incident the responder was never offered', async () => {
      const id = await createAndWaitForWave1();
      await expect(incidentService.claimIncident(id, ADMIN_ID)).rejects.toThrow(
        /already claimed|no longer open/,
      );
    });
  });

  // =======================================================================
  // Section 7 — markEnRoute / markArrived
  // =======================================================================

  describe('markEnRoute', () => {
    test('succeeds after claim', async () => {
      const id = await createAndWaitForWave1();
      await incidentService.claimIncident(id, RESPONDER_1_ID);
      await incidentService.markEnRoute(id, RESPONDER_1_ID);

      expect((await repo.findIncidentById(id))?.status).toBe(
        IncidentStatus.EN_ROUTE,
      );
    });

    test('rejects before claim', async () => {
      const id = await createAndWaitForWave1();
      await expect(
        incidentService.markEnRoute(id, RESPONDER_1_ID),
      ).rejects.toThrow(/only head to the scene after claiming/);
    });
  });

  describe('markArrived', () => {
    async function claimAndEnRoute(): Promise<string> {
      const id = await createAndWaitForWave1();
      await incidentService.claimIncident(id, RESPONDER_1_ID);
      await incidentService.markEnRoute(id, RESPONDER_1_ID);
      return id;
    }

    test('rejects when the responder is farther than 30m', async () => {
      const id = await claimAndEnRoute();
      await redis.update(RESPONDER_1_ID, 'responder', {
        latitude: INCIDENT_LOCATION.latitude + 0.01,
        longitude: INCIDENT_LOCATION.longitude + 0.01,
      });

      await expect(
        incidentService.markArrived(
          id,
          RESPONDER_1_ID,
          ArrivalConfirmationMethod.GPS,
          null,
        ),
      ).rejects.toThrow(/Must be within 30m|must be within 30m/);
    });

    test('rejects when the responder has no fresh GPS fix', async () => {
      const id = await claimAndEnRoute();
      await redis.remove(RESPONDER_1_ID, 'responder');

      await expect(
        incidentService.markArrived(
          id,
          RESPONDER_1_ID,
          ArrivalConfirmationMethod.GPS,
          null,
        ),
      ).rejects.toThrow(/No fresh GPS fix/);
    });

    test('succeeds with GPS fix at the incident location', async () => {
      const id = await claimAndEnRoute();
      await redis.update(RESPONDER_1_ID, 'responder', INCIDENT_LOCATION);

      await incidentService.markArrived(
        id,
        RESPONDER_1_ID,
        ArrivalConfirmationMethod.GPS,
        null,
      );

      const inc = await repo.findIncidentById(id);
      expect(inc?.status).toBe(IncidentStatus.ON_SCENE);
      expect(inc?.on_scene_at).toBeInstanceOf(Date);
    });
  });

  // =======================================================================
  // Section 8 — requestVerification / verify
  // =======================================================================

  describe('verify — service + DB', () => {
    test('claimant can request verification once on scene', async () => {
      const id = await createAndWaitForWave1();
      await incidentService.claimIncident(id, RESPONDER_1_ID);
      await incidentService.markEnRoute(id, RESPONDER_1_ID);
      await redis.update(RESPONDER_1_ID, 'responder', INCIDENT_LOCATION);
      await incidentService.markArrived(
        id,
        RESPONDER_1_ID,
        ArrivalConfirmationMethod.MANUAL,
        RESPONDER_1_ID,
      );

      await incidentService.requestVerification(id, RESPONDER_1_ID);
      expect((await repo.findIncidentById(id))?.status).toBe(
        IncidentStatus.AWAITING_VERIFICATION,
      );
    });

    test('claimant cannot verify their own incident', async () => {
      const id = await insertRawIncident({
        threat_category: 'HAZARD',
        targetStatus: 'AWAITING_VERIFICATION',
      });

      await expect(
        incidentService.verifyIncident(id, RESPONDER_1_ID, 'ok'),
      ).rejects.toThrow(/cannot verify an incident you claimed/);
    });

    test('other responder can verify', async () => {
      const id = await insertRawIncident({
        threat_category: 'HAZARD',
        targetStatus: 'AWAITING_VERIFICATION',
      });
      await incidentService.verifyIncident(id, RESPONDER_2_ID, 'confirmed');

      const inc = await repo.findIncidentById(id);
      expect(inc?.verified_by_id).toBe(RESPONDER_2_ID);
      expect(inc?.verified_at).toBeInstanceOf(Date);
      expect(inc?.verification_notes).toBe('confirmed');
    });

    test('admin can verify', async () => {
      const id = await insertRawIncident({
        threat_category: 'HAZARD',
        targetStatus: 'AWAITING_VERIFICATION',
      });
      await incidentService.verifyIncident(id, ADMIN_ID, 'admin sign-off');
      expect((await repo.findIncidentById(id))?.verified_by_id).toBe(ADMIN_ID);
    });

    test('super can verify', async () => {
      const id = await insertRawIncident({
        threat_category: 'HAZARD',
        targetStatus: 'AWAITING_VERIFICATION',
      });
      await incidentService.verifyIncident(id, SUPER_ID, 'super sign-off');
      expect((await repo.findIncidentById(id))?.verified_by_id).toBe(SUPER_ID);
    });

    test('cannot verify an incident not in AWAITING_VERIFICATION', async () => {
      const id = await insertRawIncident({
        threat_category: 'HAZARD',
        targetStatus: 'ON_SCENE',
      });
      await expect(
        incidentService.verifyIncident(id, RESPONDER_2_ID, 'too early'),
      ).rejects.toThrow(/not waiting for verification/);
    });
  });

  // =======================================================================
  // Section 9 — stand down
  // =======================================================================

  describe('standDown', () => {
    test('claimant can stand down before arriving (CLAIMED → DISPATCHING)', async () => {
      const id = await createAndWaitForWave1();
      await incidentService.claimIncident(id, RESPONDER_1_ID);
      await incidentService.standDown(id, RESPONDER_1_ID);

      expect((await repo.findIncidentById(id))?.status).toBe(
        IncidentStatus.DISPATCHING,
      );
    });

    test('cannot stand down after arriving', async () => {
      const id = await createAndWaitForWave1();
      await incidentService.claimIncident(id, RESPONDER_1_ID);
      await incidentService.markEnRoute(id, RESPONDER_1_ID);
      await redis.update(RESPONDER_1_ID, 'responder', INCIDENT_LOCATION);
      await incidentService.markArrived(
        id,
        RESPONDER_1_ID,
        ArrivalConfirmationMethod.MANUAL,
        RESPONDER_1_ID,
      );

      await expect(
        incidentService.standDown(id, RESPONDER_1_ID),
      ).rejects.toThrow(/only stand down before arriving/);
    });

    test('non-claimant cannot stand down', async () => {
      const id = await createAndWaitForWave1();
      await incidentService.claimIncident(id, RESPONDER_1_ID);

      await expect(
        incidentService.standDown(id, RESPONDER_2_ID),
      ).rejects.toThrow(/only stand down before arriving/);
    });
  });

  // =======================================================================
  // Section 10 — cancel
  // =======================================================================

  describe('cancel', () => {
    test('claimant can cancel a CLAIMED incident', async () => {
      const id = await createAndWaitForWave1();
      await incidentService.claimIncident(id, RESPONDER_1_ID);
      await incidentService.cancelIncident(id, RESPONDER_1_ID);

      const inc = await repo.findIncidentById(id);
      expect(inc?.status).toBe(IncidentStatus.CANCELLED);
      expect(inc?.cancelled_at).toBeInstanceOf(Date);
    });

    test('cannot cancel a RESOLVED incident', async () => {
      const id = await insertRawIncident({ targetStatus: 'ON_SCENE' });
      await incidentService.resolveIncident(
        id,
        IncidentOutcome.CONFIRMED,
        RESPONDER_1_ID,
      );

      await expect(
        incidentService.cancelIncident(id, RESPONDER_1_ID),
      ).rejects.toThrow(/already closed/);
    });

    test('cancelling stands down NOTIFIED peers (regression)', async () => {
      const id = await createAndWaitForWave1();
      const before = await db.query<{ status: string }>(
        `SELECT status FROM incident_peer_response
          WHERE incident_id=$1 AND peer_driver_id=$2`,
        [id, PEER_DRIVER_ID],
      );
      expect(before.rows[0]?.status).toBe('notified');

      await incidentService.cancelIncident(id, RESPONDER_1_ID);

      const after = await db.query<{ status: string }>(
        `SELECT status FROM incident_peer_response
          WHERE incident_id=$1 AND peer_driver_id=$2`,
        [id, PEER_DRIVER_ID],
      );
      expect(after.rows[0]?.status).toBe('stood_down');
    });
  });

  // =======================================================================
  // Section 11 — peer stand-down regression
  // =======================================================================

  describe('peer stand-down on terminal status (regression)', () => {
    test('NOTIFIED peer → stood_down on resolve', async () => {
      const id = await createAndWaitForWave1();
      await incidentService.claimIncident(id, RESPONDER_1_ID);
      await redis.update(RESPONDER_1_ID, 'responder', INCIDENT_LOCATION);
      await incidentService.markArrived(
        id,
        RESPONDER_1_ID,
        ArrivalConfirmationMethod.MANUAL,
        RESPONDER_1_ID,
      );

      const before = await db.query<{ status: string }>(
        `SELECT status FROM incident_peer_response
          WHERE incident_id=$1 AND peer_driver_id=$2`,
        [id, PEER_DRIVER_ID],
      );
      expect(before.rows[0]?.status).toBe('notified');

      await incidentService.resolveIncident(
        id,
        IncidentOutcome.CONFIRMED,
        RESPONDER_1_ID,
      );

      const after = await db.query<{ status: string }>(
        `SELECT status FROM incident_peer_response
          WHERE incident_id=$1 AND peer_driver_id=$2`,
        [id, PEER_DRIVER_ID],
      );
      expect(after.rows[0]?.status).toBe('stood_down');
    });

    test('EN_ROUTE peer → stood_down on resolve', async () => {
      const id = await createAndWaitForWave1();
      await db.query(
        `UPDATE incident_peer_response
            SET status='en_route', responded_at=now()
          WHERE incident_id=$1 AND peer_driver_id=$2`,
        [id, PEER_DRIVER_ID],
      );
      await incidentService.claimIncident(id, RESPONDER_1_ID);
      await redis.update(RESPONDER_1_ID, 'responder', INCIDENT_LOCATION);
      await incidentService.markArrived(
        id,
        RESPONDER_1_ID,
        ArrivalConfirmationMethod.MANUAL,
        RESPONDER_1_ID,
      );
      await incidentService.resolveIncident(
        id,
        IncidentOutcome.CONFIRMED,
        RESPONDER_1_ID,
      );

      const after = await db.query<{ status: string }>(
        `SELECT status FROM incident_peer_response
          WHERE incident_id=$1 AND peer_driver_id=$2`,
        [id, PEER_DRIVER_ID],
      );
      expect(after.rows[0]?.status).toBe('stood_down');
    });
  });

  // =======================================================================
  // Section 12 — peer response edge cases
  // =======================================================================

  describe('recordPeerResponse', () => {
    test('physical response on HAZARD incident is rejected (service-level)', async () => {
      const id = await insertRawIncident({
        threat_category: 'HAZARD',
        targetStatus: 'DISPATCHING',
      });
      await db.query(
        `INSERT INTO incident_peer_response
           (incident_id, peer_driver_id, status)
         VALUES ($1, $2, 'notified')`,
        [id, PEER_DRIVER_ID],
      );

      await expect(
        incidentService.recordPeerResponse(
          id,
          PEER_DRIVER_ID,
          PeerResponseStatus.EN_ROUTE,
        ),
      ).rejects.toThrow(/too dangerous/);
    });

    test('response on RESOLVED incident is rejected', async () => {
      const id = await insertRawIncident({ targetStatus: 'ON_SCENE' });
      await db.query(
        `INSERT INTO incident_peer_response
           (incident_id, peer_driver_id, status)
         VALUES ($1, $2, 'notified')`,
        [id, PEER_DRIVER_ID],
      );
      await incidentService.resolveIncident(
        id,
        IncidentOutcome.CONFIRMED,
        RESPONDER_1_ID,
      );

      await expect(
        incidentService.recordPeerResponse(
          id,
          PEER_DRIVER_ID,
          PeerResponseStatus.ACKNOWLEDGED,
        ),
      ).rejects.toThrow(/already closed/);
    });
  });

  // =======================================================================
  // Section 12b — peer dispatch: victim exclusion (regression)
  // =======================================================================

  describe('peer dispatch victim exclusion (regression)', () => {
    test('victim is excluded from incident_peer_response even at the incident location', async () => {
      // DRIVER_ID (victim) and PEER_DRIVER_ID are both at
      // INCIDENT_LOCATION in Redis (see resetResponderGps). Without the
      // victim-exclusion filter in PeerDispatchService, findNearby would
      // return both, filterOnDutyDrivers would pass both, and both would
      // end up in incident_peer_response — the victim would then get
      // incident.peer_nearby socket events about their own incident and
      // could peer-respond to it (hitting the single-commitment gate on
      // every subsequent legitimate peer call).
      const id = await createAndWaitForWave1();

      // Wait for peer dispatch to complete so PEER_DRIVER_ID's row exists.
      await waitFor(
        async () => {
          const r = await db.query<{ c: string }>(
            `SELECT COUNT(*)::text AS c
               FROM incident_peer_response
              WHERE incident_id = $1 AND peer_driver_id = $2`,
            [id, PEER_DRIVER_ID],
          );
          return Number(r.rows[0]?.c ?? 0) > 0;
        },
        { label: 'PEER_DRIVER_ID notified about the incident' },
      );

      // The peer was notified (proves peer dispatch actually ran).
      const peerRow = await db.query<{ status: string }>(
        `SELECT status FROM incident_peer_response
          WHERE incident_id = $1 AND peer_driver_id = $2`,
        [id, PEER_DRIVER_ID],
      );
      expect(peerRow.rows[0]?.status).toBe('notified');

      // The victim was NOT — even though they're at the incident location.
      const victimRow = await db.query<{ status: string }>(
        `SELECT status FROM incident_peer_response
          WHERE incident_id = $1 AND peer_driver_id = $2`,
        [id, DRIVER_ID],
      );
      expect(victimRow.rows).toHaveLength(0);
    });

    test('victim cannot record a peer response to their own incident', async () => {
      // Belt-and-braces: even if a legacy/alternate-path insert
      // re-introduces a self-row (incident_id, peer_driver_id = victim),
      // the service-level gate in IncidentService.recordPeerResponse must
      // refuse it outright.
      const id = await createAndWaitForWave1();

      await db.query(
        `INSERT INTO incident_peer_response
           (incident_id, peer_driver_id, status)
         VALUES ($1, $2, 'notified')`,
        [id, DRIVER_ID],
      );

      await expect(
        incidentService.recordPeerResponse(
          id,
          DRIVER_ID,
          PeerResponseStatus.ACKNOWLEDGED,
        ),
      ).rejects.toThrow(/own incident/);
    });
  });

  // =======================================================================
  // Section 13 — resolve role matrix
  // =======================================================================

  describe('resolve — role matrix', () => {
    test('claimant can resolve an ASSIST incident', async () => {
      const id = await insertRawIncident({ targetStatus: 'ON_SCENE' });
      await incidentService.resolveIncident(
        id,
        IncidentOutcome.CONFIRMED,
        RESPONDER_1_ID,
      );
      expect((await repo.findIncidentById(id))?.status).toBe(
        IncidentStatus.RESOLVED,
      );
    });

    test('admin can resolve', async () => {
      const id = await insertRawIncident({ targetStatus: 'ON_SCENE' });
      await incidentService.resolveIncident(
        id,
        IncidentOutcome.CONFIRMED,
        ADMIN_ID,
      );
      expect((await repo.findIncidentById(id))?.status).toBe(
        IncidentStatus.RESOLVED,
      );
    });

    test('super can resolve', async () => {
      const id = await insertRawIncident({ targetStatus: 'ON_SCENE' });
      await incidentService.resolveIncident(
        id,
        IncidentOutcome.CONFIRMED,
        SUPER_ID,
      );
      expect((await repo.findIncidentById(id))?.status).toBe(
        IncidentStatus.RESOLVED,
      );
    });

    test('non-claimant responder cannot resolve', async () => {
      const id = await insertRawIncident({
        targetStatus: 'ON_SCENE',
        claimed_by_id: RESPONDER_1_ID,
      });
      await expect(
        incidentService.resolveIncident(
          id,
          IncidentOutcome.CONFIRMED,
          RESPONDER_2_ID,
        ),
      ).rejects.toThrow(/Only the claimant/);
    });

    test('HAZARD resolve without verification → needs_verification', async () => {
      const id = await insertRawIncident({
        threat_category: 'HAZARD',
        targetStatus: 'ON_SCENE',
      });
      await expect(
        incidentService.resolveIncident(
          id,
          IncidentOutcome.CONFIRMED,
          RESPONDER_1_ID,
        ),
      ).rejects.toThrow(/verification/);
    });

    test('outcome=unresolved → invalid_outcome', async () => {
      const id = await insertRawIncident({ targetStatus: 'ON_SCENE' });
      await expect(
        incidentService.resolveIncident(
          id,
          IncidentOutcome.UNRESOLVED,
          RESPONDER_1_ID,
        ),
      ).rejects.toThrow(/real outcome/);
    });
  });

  // =======================================================================
  // Section 14 — threat level / severity update
  // =======================================================================

  describe('updateThreatLevel & updateSeverity', () => {
    test('claimant can update threat level', async () => {
      const id = await insertRawIncident({
        threat_category: 'DE_ESCALATABLE',
        threat_level: 'ACTIVE_THREAT',
        targetStatus: 'CLAIMED',
      });
      await incidentService.updateThreatLevel(
        id,
        ThreatLevel.DE_ESCALATED,
        RESPONDER_1_ID,
      );
      expect((await repo.findIncidentById(id))?.threat_level).toBe(
        ThreatLevel.DE_ESCALATED,
      );
    });

    test('non-claimant responder cannot update threat level', async () => {
      const id = await insertRawIncident({
        threat_category: 'DE_ESCALATABLE',
        threat_level: 'ACTIVE_THREAT',
        targetStatus: 'CLAIMED',
        claimed_by_id: RESPONDER_1_ID,
      });
      await expect(
        incidentService.updateThreatLevel(
          id,
          ThreatLevel.DE_ESCALATED,
          RESPONDER_2_ID,
        ),
      ).rejects.toThrow(/not found, already closed, or already/);
    });

    test('RESOLVED incident cannot update threat level', async () => {
      const id = await insertRawIncident({ targetStatus: 'ON_SCENE' });
      await incidentService.resolveIncident(
        id,
        IncidentOutcome.CONFIRMED,
        RESPONDER_1_ID,
      );
      await expect(
        incidentService.updateThreatLevel(
          id,
          ThreatLevel.ACTIVE_THREAT,
          RESPONDER_1_ID,
        ),
      ).rejects.toThrow(/already closed/);
    });

    test('claimant can update severity', async () => {
      const id = await insertRawIncident({
        targetStatus: 'CLAIMED',
        severity: 'MINOR',
      });
      await incidentService.updateSeverity(
        id,
        IncidentSeverity.SERIOUS,
        RESPONDER_1_ID,
      );
      expect((await repo.findIncidentById(id))?.severity).toBe(
        IncidentSeverity.SERIOUS,
      );
    });

    test('RESOLVED incident cannot update severity', async () => {
      const id = await insertRawIncident({ targetStatus: 'ON_SCENE' });
      await incidentService.resolveIncident(
        id,
        IncidentOutcome.CONFIRMED,
        RESPONDER_1_ID,
      );
      await expect(
        incidentService.updateSeverity(
          id,
          IncidentSeverity.CRITICAL,
          RESPONDER_1_ID,
        ),
      ).rejects.toThrow(/already closed/);
    });
  });

  // =======================================================================
  // Section 15 — escalate + assign
  // =======================================================================

  describe('escalate + assignResponderByCenter', () => {
    test('claimant can escalate and a row is created', async () => {
      const id = await createAndWaitForWave1();
      await incidentService.claimIncident(id, RESPONDER_1_ID);

      const escalationId = await incidentService.escalateIncident(
        id,
        CC_ID,
        'MANUAL_INTERVENTION' as never,
        RESPONDER_1_ID,
        'requesting backup',
      );

      expect(escalationId).toBeDefined();
      expect((await repo.findIncidentById(id))?.status).toBe(
        IncidentStatus.ESCALATED,
      );

      const rows = await db.query<{ reason: string }>(
        `SELECT reason FROM incident_escalation WHERE incident_id=$1`,
        [id],
      );
      expect(rows.rows).toHaveLength(1);
    });

    test('cannot escalate a RESOLVED incident', async () => {
      const id = await insertRawIncident({ targetStatus: 'ON_SCENE' });
      await incidentService.resolveIncident(
        id,
        IncidentOutcome.CONFIRMED,
        RESPONDER_1_ID,
      );

      await expect(
        incidentService.escalateIncident(
          id,
          CC_ID,
          'MANUAL_INTERVENTION' as never,
          RESPONDER_1_ID,
        ),
      ).rejects.toThrow(/already/);
    });

    test('admin can assign a responder on ESCALATED incident', async () => {
      const id = await insertRawIncident({ targetStatus: 'ESCALATED' });
      const assignmentId = await incidentService.assignResponderByCenter(
        id,
        RESPONDER_1_ID,
        ADMIN_ID,
      );
      expect(assignmentId).toBeDefined();
    });

    test('cannot assign on non-ESCALATED incident', async () => {
      const id = await insertRawIncident({ targetStatus: 'ON_SCENE' });
      await expect(
        incidentService.assignResponderByCenter(id, RESPONDER_1_ID, ADMIN_ID),
      ).rejects.toThrow(/Only escalated/);
    });

    test('rejects duplicate assignment (uq_assignment_per_responder)', async () => {
      const id = await insertRawIncident({ targetStatus: 'ESCALATED' });
      await incidentService.assignResponderByCenter(
        id,
        RESPONDER_1_ID,
        ADMIN_ID,
      );

      await expect(
        incidentService.assignResponderByCenter(id, RESPONDER_1_ID, ADMIN_ID),
      ).rejects.toThrow(/already assigned/);
    });
  });

  // =======================================================================
  // Section 16 — findIncidentByIdForActor
  // =======================================================================

  describe('findIncidentByIdForActor', () => {
    test('claimant gets full driver details; bystander gets minimal', async () => {
      const id = await createAndWaitForWave1();
      await incidentService.claimIncident(id, RESPONDER_1_ID);

      const asClaimant = await repo.findIncidentByIdForActor(
        id,
        RESPONDER_1_ID,
      );
      expect(asClaimant?.driver?.visibility).toBe('full');
      expect(asClaimant?.driver?.blood_type).toBe('O+');
      expect(asClaimant?.driver?.plate_number).toBe('ABC 1234');
      expect(asClaimant?.driver?.medical_conditions).toBe('None');
      expect(asClaimant?.responder?.user_id).toBe(RESPONDER_1_ID);

      const asBystander = await repo.findIncidentByIdForActor(
        id,
        RESPONDER_2_ID,
      );
      expect(asBystander?.driver?.visibility).toBe('minimal');
      expect(asBystander?.driver?.blood_type).toBeNull();
      expect(asBystander?.driver?.plate_number).toBeNull();
    });

    test('driver viewing own incident gets no self-brief', async () => {
      const id = await insertRawIncident({ targetStatus: 'DISPATCHING' });
      const result = await repo.findIncidentByIdForActor(id, DRIVER_ID);
      expect(result?.driver).toBeNull();
    });
  });

  // =======================================================================
  // Section 17 — reads & filters
  // =======================================================================

  describe('reads & filters', () => {
    test('findOpenIncidentsByDriver excludes resolved', async () => {
      const openId = await insertRawIncident({ targetStatus: 'DISPATCHING' });
      const resolvedId = await insertRawIncident({ targetStatus: 'ON_SCENE' });
      await incidentService.resolveIncident(
        resolvedId,
        IncidentOutcome.CONFIRMED,
        RESPONDER_1_ID,
      );

      const open = await repo.findOpenIncidentsByDriver(DRIVER_ID);
      const ids = open.map((i) => i.id);
      expect(ids).toContain(openId);
      expect(ids).not.toContain(resolvedId);
    });

    test('findOpenIncidentsByDriver excludes other drivers’ incidents', async () => {
      const openId = await insertRawIncident({ targetStatus: 'DISPATCHING' });
      const open = await repo.findOpenIncidentsByDriver(PEER_DRIVER_ID);
      expect(open.map((i) => i.id)).not.toContain(openId);
    });

    test('getActiveResponderIdsOnIncident returns only active', async () => {
      const id = await createAndWaitForWave1();
      await db.query(
        `UPDATE incident_responder_assignment SET status='CLAIMED'
          WHERE incident_id=$1 AND responder_id=$2`,
        [id, RESPONDER_1_ID],
      );
      await db.query(
        `UPDATE incident_responder_assignment SET status='DECLINED'
          WHERE incident_id=$1 AND responder_id=$2`,
        [id, RESPONDER_2_ID],
      );

      const active = await repo.getActiveResponderIdsOnIncident(id);
      expect(active).toContain(RESPONDER_1_ID);
      expect(active).not.toContain(RESPONDER_2_ID);
    });

    test('filterOnDutyResponders drops off-duty / soft-deleted', async () => {
      await db.query(
        `UPDATE r_profile SET availability='off_duty' WHERE user_id=$1`,
        [RESPONDER_2_ID],
      );

      const active = await repo.filterOnDutyResponders([
        RESPONDER_1_ID,
        RESPONDER_2_ID,
      ]);
      expect(active).toEqual([RESPONDER_1_ID]);

      await db.query(
        `UPDATE r_profile SET availability='on_duty' WHERE user_id=$1`,
        [RESPONDER_2_ID],
      );
    });

    test('filterOnDutyDrivers drops off-duty / soft-deleted', async () => {
      await db.query(
        `UPDATE d_profile SET duty_status='off_duty' WHERE user_id=$1`,
        [PEER_DRIVER_ID],
      );

      const active = await repo.filterOnDutyDrivers([
        DRIVER_ID,
        PEER_DRIVER_ID,
      ]);
      expect(active).toEqual([DRIVER_ID]);

      await db.query(
        `UPDATE d_profile SET duty_status='on_duty' WHERE user_id=$1`,
        [PEER_DRIVER_ID],
      );
    });

    test.each([
      ['DETECTED', true],
      ['DISPATCHING', true],
      ['CLAIMED', false],
      ['EN_ROUTE', false],
      ['ON_SCENE', false],
    ] as const)(
      'isIncidentUnclaimed(%s) = %s',
      async (targetStatus, expected) => {
        const id = await insertRawIncident({ targetStatus });
        expect(await repo.isIncidentUnclaimed(id)).toBe(expected);
      },
    );
  });

  // =======================================================================
  // Section 18 — authorization matrix
  // =======================================================================

  describe('canUserViewIncident', () => {
    test('victim driver can view', async () => {
      const id = await insertRawIncident();
      expect(await repo.canUserViewIncident(id, DRIVER_ID, 'driver')).toBe(
        true,
      );
    });

    test('claimed responder can view', async () => {
      const id = await insertRawIncident({ targetStatus: 'CLAIMED' });
      expect(
        await repo.canUserViewIncident(id, RESPONDER_1_ID, 'responder'),
      ).toBe(true);
    });

    test('offered responder can view', async () => {
      const id = await createAndWaitForWave1();
      expect(
        await repo.canUserViewIncident(id, RESPONDER_1_ID, 'responder'),
      ).toBe(true);
    });

    test('notified peer can view', async () => {
      const id = await createAndWaitForWave1();
      expect(await repo.canUserViewIncident(id, PEER_DRIVER_ID, 'driver')).toBe(
        true,
      );
    });

    test('unrelated driver cannot view', async () => {
      const id = await insertRawIncident({ targetStatus: 'DISPATCHING' });
      expect(
        await repo.canUserViewIncident(id, UNRELATED_DRIVER_ID, 'driver'),
      ).toBe(false);
    });

    test('admin of the escalation CC can view', async () => {
      const id = await insertRawIncident({ targetStatus: 'DISPATCHING' });
      await db.query(
        `INSERT INTO incident_escalation
           (incident_id, command_center_id, reason, escalated_by_id, escalated_at)
         VALUES ($1, $2, 'MANUAL_INTERVENTION', NULL, now())`,
        [id, CC_ID],
      );
      await db.query(`UPDATE incident SET status='ESCALATED' WHERE id=$1`, [
        id,
      ]);

      expect(await repo.canUserViewIncident(id, ADMIN_ID, 'admin')).toBe(true);
    });

    test('super can view anything', async () => {
      const id = await insertRawIncident({ targetStatus: 'DISPATCHING' });
      expect(await repo.canUserViewIncident(id, SUPER_ID, 'super')).toBe(true);
    });
  });

  // =======================================================================
  // Section 19 — timeline
  // =======================================================================

  describe('getIncidentTimeline', () => {
    test('returns events ordered ascending by timestamp', async () => {
      const id = await createAndWaitForWave1();
      await incidentService.claimIncident(id, RESPONDER_1_ID);
      await incidentService.markEnRoute(id, RESPONDER_1_ID);
      await redis.update(RESPONDER_1_ID, 'responder', INCIDENT_LOCATION);
      await incidentService.markArrived(
        id,
        RESPONDER_1_ID,
        ArrivalConfirmationMethod.MANUAL,
        RESPONDER_1_ID,
      );
      await incidentService.resolveIncident(
        id,
        IncidentOutcome.CONFIRMED,
        RESPONDER_1_ID,
      );

      const events = await repo.getIncidentTimeline(id);
      expect(events.length).toBeGreaterThanOrEqual(4);

      for (let i = 1; i < events.length; i++) {
        expect(new Date(events[i - 1].at).getTime()).toBeLessThanOrEqual(
          new Date(events[i].at).getTime(),
        );
      }

      const kinds = new Set(events.map((e) => e.kind));
      expect(kinds.has('incident_created')).toBe(true);
      expect(kinds.has('responder_claimed')).toBe(true);
      expect(kinds.has('responder_en_route')).toBe(true);
      expect(kinds.has('responder_arrived')).toBe(true);
      expect(kinds.has('incident_resolved')).toBe(true);
    });
  });

  // =======================================================================
  // Section 20 — full end-to-end lifecycle
  // =======================================================================

  describe('resolve — end to end', () => {
    test('claimant can resolve an ASSIST incident and peers are stood down', async () => {
      const id = await createAndWaitForWave1();
      await incidentService.claimIncident(id, RESPONDER_1_ID);
      await redis.update(RESPONDER_1_ID, 'responder', INCIDENT_LOCATION);
      await incidentService.markArrived(
        id,
        RESPONDER_1_ID,
        ArrivalConfirmationMethod.MANUAL,
        RESPONDER_1_ID,
      );

      await incidentService.resolveIncident(
        id,
        IncidentOutcome.CONFIRMED,
        RESPONDER_1_ID,
      );

      const incident = await repo.findIncidentById(id);
      expect(incident?.status).toBe(IncidentStatus.RESOLVED);
      expect(incident?.resolved_at).toBeInstanceOf(Date);
      expect(incident?.resolved_by_id).toBe(RESPONDER_1_ID);

      const peers = await db.query<{ status: string }>(
        `SELECT status FROM incident_peer_response WHERE incident_id = $1`,
        [id],
      );
      for (const row of peers.rows) {
        expect(row.status).toBe('stood_down');
      }
    });
  });

    // =======================================================================
  // Section 12c — peer eligibility widening (regression)
  //
  // Asserts the widened rule: `UNKNOWN` severity joins `MINOR`, and
  // `ACTIVE_THREAT` joins `CLEAR` — both still require ASSIST + not GUN/BLADE.
  // These would have failed under the previous "MINOR + CLEAR only" rule.
  // =======================================================================

  describe('peer eligibility widening (regression)', () => {
    test('peer dispatch runs on ASSIST incident with UNKNOWN severity', async () => {
      // Previously UNKNOWN severity was excluded (only MINOR was eligible).
      // The create path defaults severity to UNKNOWN when not passed — but
      // baseIncidentDto forces MINOR, so this exercises the new rule
      // explicitly rather than relying on the DB default.
      const id = await incidentService.createIncident(
        { ...baseIncidentDto, severity: IncidentSeverity.UNKNOWN },
        DRIVER_ID,
      );

      await waitFor(
        async () => {
          const r = await db.query<{ c: string }>(
            `SELECT COUNT(*)::text AS c
               FROM incident_peer_response
              WHERE incident_id = $1 AND peer_driver_id = $2`,
            [id, PEER_DRIVER_ID],
          );
          return Number(r.rows[0]?.c ?? 0) > 0;
        },
        { label: 'peer notified for UNKNOWN-severity incident' },
      );
    });

    test('recordPeerResponse allows en_route on ASSIST + UNKNOWN severity', async () => {
      // Under the old rule this threw ForbiddenException("too dangerous").
      // With UNKNOWN severity now eligible, peers can accept the offer.
      const id = await insertRawIncident({
        threat_category: 'ASSIST',
        threat_level: 'CLEAR',
        severity: 'UNKNOWN',
        targetStatus: 'DISPATCHING',
      });
      await db.query(
        `INSERT INTO incident_peer_response (incident_id, peer_driver_id, status)
         VALUES ($1, $2, 'notified')`,
        [id, PEER_DRIVER_ID],
      );

      await expect(
        incidentService.recordPeerResponse(
          id,
          PEER_DRIVER_ID,
          PeerResponseStatus.EN_ROUTE,
        ),
      ).resolves.toBeUndefined();
    });

    test('en_route peer is NOT stood down when threat_level moves CLEAR → ACTIVE_THREAT', async () => {
      // The STAND_DOWN_INELIGIBLE_PEERS CTE inside updateThreatLevel only
      // stands down peers when `NOT peerEligibleSql(c)` is true. Under the
      // old rule ACTIVE_THREAT was ineligible, so a CLEAR → ACTIVE_THREAT
      // flip on an ASSIST incident stood down every committed peer. Under
      // the new rule ACTIVE_THREAT is eligible — the CTE does nothing.
      const id = await insertRawIncident({
        threat_category: 'ASSIST',
        threat_level: 'CLEAR',
        severity: 'MINOR',
        targetStatus: 'CLAIMED',
      });
      await db.query(
        `INSERT INTO incident_peer_response (incident_id, peer_driver_id, status, responded_at)
         VALUES ($1, $2, 'en_route', now())`,
        [id, PEER_DRIVER_ID],
      );

      await incidentService.updateThreatLevel(
        id,
        ThreatLevel.ACTIVE_THREAT,
        RESPONDER_1_ID,
      );

      const after = await db.query<{ status: string }>(
        `SELECT status FROM incident_peer_response
          WHERE incident_id = $1 AND peer_driver_id = $2`,
        [id, PEER_DRIVER_ID],
      );
      expect(after.rows[0]?.status).toBe('en_route');
    });

    test('en_route peer IS still stood down when threat_level moves CLEAR → DE_ESCALATED', async () => {
      // Sanity check that the exclusion still works: DE_ESCALATED is NOT in
      // the new eligible set (only CLEAR and ACTIVE_THREAT are), so the
      // stand-down CTE still fires.
      const id = await insertRawIncident({
        threat_category: 'ASSIST',
        threat_level: 'CLEAR',
        severity: 'MINOR',
        targetStatus: 'CLAIMED',
      });
      await db.query(
        `INSERT INTO incident_peer_response (incident_id, peer_driver_id, status, responded_at)
         VALUES ($1, $2, 'en_route', now())`,
        [id, PEER_DRIVER_ID],
      );

      await incidentService.updateThreatLevel(
        id,
        ThreatLevel.DE_ESCALATED,
        RESPONDER_1_ID,
      );

      const after = await db.query<{ status: string }>(
        `SELECT status FROM incident_peer_response
          WHERE incident_id = $1 AND peer_driver_id = $2`,
        [id, PEER_DRIVER_ID],
      );
      expect(after.rows[0]?.status).toBe('stood_down');
    });
  });
});
