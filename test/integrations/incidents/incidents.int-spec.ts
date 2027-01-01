/**
 * Incidents Module — Integration Tests
 *
 * Boots the real `IncidentModule` against the `.env.test` Postgres + Redis.
 * Run `npm run migrate:up:test` first (needs migrations through 024).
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
import { TrackingService } from '../../../src/modules/incidents/incident-tracking.service';
import { DatabaseService } from '../../../src/database/database.service';
import { RedisService } from '../../../src/modules/redis/redis.service';
import { Role } from '../../../src/common/enums/role-enum';
import {
  IncidentEvents,
  type IncidentCreatedEvent,
  type IncidentStatusChangedEvent,
  type IncidentTrackingUpdatedEvent,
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
import { EscalationReason } from '../../../src/modules/incidents/enums/escalation-reason.enum';
import type { CreateIncidentDto } from '../../../src/modules/incidents/dto/create-incident.dto';
import type { CreateIncidentReportDto } from '../../../src/modules/incidents/dto/create-incident-report.dto';

/**
 * Real DB + Redis integration tests. `TRUNCATE` needs ACCESS EXCLUSIVE on
 * every listed table; when a previous test left async work in flight
 * (wave dispatch, peer dispatch, comms), that work holds a lock on
 * incident_responder_assignment / incident_dispatch_wave and `TRUNCATE`
 * blocks until it commits. The default 5 s hook timeout was too tight —
 * the retry loop in `truncate()` needs more headroom than 5 s to actually
 * complete its attempts.
 */
jest.setTimeout(15_000);

const CC_ID = '11111111-1111-4111-8111-111111111111';
const DRIVER_ID = '22222222-2222-4222-8222-222222222222';
const PEER_ID = '33333333-3333-4333-8333-333333333333';
const R1 = '44444444-4444-4444-8444-444444444444';
const R2 = '55555555-5555-4555-8555-555555555555';
const R3 = '88888888-8888-4888-8888-888888888883';
const R4 = '88888888-8888-4888-8888-888888888884';
const ADMIN_ID = '66666666-6666-4666-8666-666666666666';
const SUPER_ID = '77777777-7777-4777-8777-777777777777';
const UNRELATED_ID = '99999999-9999-4999-8999-999999999999';
const RESPONDERS = [R1, R2, R3, R4];
/** Letters only: chck_f_name_format rejects digits. */
const RESPONDER_NAMES = ['Alice', 'Bob', 'Carla', 'Daniel'];
const USERS = [DRIVER_ID, PEER_ID, ...RESPONDERS, ADMIN_ID, SUPER_ID];
const HERE = { latitude: 14.6, longitude: 121.0 };
const FAR = { latitude: 14.61, longitude: 121.01 };

type Target =
  | 'DETECTED'
  | 'DISPATCHING'
  | 'CLAIMED'
  | 'EN_ROUTE'
  | 'ON_SCENE'
  | 'AWAITING_VERIFICATION'
  | 'ESCALATED';

async function waitFor(
  fn: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 5_000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

describe('Incidents Module (integration)', () => {
  let app: NestFastifyApplication;
  let service: IncidentService;
  let repo: IncidentRepository;
  let tracking: TrackingService;
  let waves: WaveDispatchService;
  let db: DatabaseService;
  let redis: RedisService;
  let events: EventEmitter2;

  beforeAll(async () => {
    const moduleRef: TestingModule = await Test.createTestingModule({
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

    service = moduleRef.get(IncidentService);
    repo = moduleRef.get(IncidentRepository);
    tracking = moduleRef.get(TrackingService);
    waves = moduleRef.get(WaveDispatchService);
    db = moduleRef.get(DatabaseService);
    redis = moduleRef.get(RedisService);
    events = moduleRef.get(EventEmitter2);

    await truncate();
    await seed();
  });

  afterAll(async () => {
    for (const id of RESPONDERS) await redis?.remove(id, 'responder');
    for (const id of [DRIVER_ID, PEER_ID]) await redis?.remove(id, 'driver');
    if (db) {
      await truncate();
      await unseed();
    }
    await app?.close();
  });

  beforeEach(async () => {
    await truncate();
    // Reset GPS every test: some tests move or remove a responder.
    for (const id of RESPONDERS) await redis.update(id, 'responder', HERE);
    for (const id of [DRIVER_ID, PEER_ID]) {
      await redis.update(id, 'driver', HERE);
    }
  });

  afterEach(async () => {
    // Wait a bit longer for any in-flight async work (wave dispatch, peer
    // dispatch, comms) to finish before the next test's TRUNCATE. 100 ms was
    // too tight under load; 250 ms gives the fire-and-forget listeners a
    // better shot at committing before we try to grab an exclusive lock.
    await new Promise((r) => setTimeout(r, 250));
    waves?.onModuleDestroy();
  });

  // --- fixtures ----------------------------------------------------------

  /**
   * TRUNCATE needs ACCESS EXCLUSIVE on every listed table. When a previous
   * test left async work in flight (wave dispatch, peer dispatch, comms),
   * that work holds a lock on incident_responder_assignment /
   * incident_dispatch_wave and TRUNCATE blocks until it commits — which can
   * exceed the 5 s Jest hook timeout and kill the next test before it even
   * starts.
   *
   * Fix: fail fast on a lock (SET LOCAL lock_timeout) and retry. Bounded per
   * attempt, so the hook budget stays sane. 55P03 = lock_not_available.
   * Worst case ≈ 30 × (250 ms wait + ~overhead) + 29 × 100 ms sleep ≈ 10.5 s
   * — fits inside the 15 s jest.setTimeout above.
   */
  async function truncate(): Promise<void> {
    const maxAttempts = 30;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        await db.withTransaction(async (client) => {
          await client.query(`SET LOCAL lock_timeout = '250ms'`);
          await client.query(
            `TRUNCATE incident_peer_response, incident_responder_assignment,
               incident_dispatch_wave, incident_escalation, incident_report,
               incident CASCADE`,
          );
        });
        return;
      } catch (error) {
        const code = (error as { code?: string }).code;
        const isLast = attempt === maxAttempts - 1;
        if (code === '55P03' && !isLast) {
          await new Promise((r) => setTimeout(r, 100));
          continue;
        }
        throw error;
      }
    }
  }

  async function unseed(): Promise<void> {
    await db.query(`DELETE FROM user_account WHERE id = ANY($1::uuid[])`, [
      USERS,
    ]);
    await db.query(`DELETE FROM command_center WHERE id = $1`, [CC_ID]);
  }

  async function seed(): Promise<void> {
    await unseed();
    await db.query(
      `INSERT INTO command_center (id, name, type, branch, location)
       VALUES ($1, 'Test Barangay', 'barangay', 'Main',
               ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography)`,
      [CC_ID, HERE.longitude, HERE.latitude],
    );
    const user = (id: string, first: string, role: string, cc: string | null) =>
      db.query(
        `INSERT INTO user_account
           (id, f_name, l_name, email, role, command_center_id,
            password_hash, account_status)
         VALUES ($1, $2, 'Test', $3, $4, $5, 'x', 'active')`,
        [id, first, `${first.toLowerCase()}.int@bantai.local`, role, cc],
      );

    await user(DRIVER_ID, 'John', 'driver', null);
    await user(PEER_ID, 'Pat', 'driver', null);
    for (const [i, id] of RESPONDERS.entries()) {
      await user(id, RESPONDER_NAMES[i], 'responder', CC_ID);
      await db.query(
        `INSERT INTO r_profile (user_id, agency, availability)
         VALUES ($1, 'barangay_tanod', 'on_duty')`,
        [id],
      );
    }
    await user(ADMIN_ID, 'Admin', 'admin', CC_ID);
    await user(SUPER_ID, 'Super', 'super', null);

    for (const [id, provider, serviceId, plate] of [
      [DRIVER_ID, 'angkas', 'angkas-12345', 'ABC 1234'],
      [PEER_ID, 'joyride', 'joyride-67890', 'XYZ 9876'],
    ]) {
      await db.query(
        `INSERT INTO d_profile
           (user_id, service_provider, service_id, plate_number, blood_type,
            license_number, license_expires_at, years_riding, vehicle_model,
            vehicle_color, medical_conditions, data_sharing_consented_at,
            duty_status)
         VALUES ($1, $2, $3, $4, 'O+', 'A-MT',
                 CURRENT_DATE + INTERVAL '2 years', 3, 'Honda Click', 'Black',
                 'None', now(), 'on_duty')`,
        [id, provider, serviceId, plate],
      );
    }
  }

  // --- helpers -----------------------------------------------------------

  const dto: CreateIncidentDto = {
    trigger_source: TriggerSource.MANUAL_SOS,
    threat_type: ThreatType.COLLISION,
    threat_category: ThreatCategory.ASSIST,
    severity: IncidentSeverity.MINOR,
    location: HERE,
    evidence: [],
  };

  const incident = async (id: string) => (await repo.findIncidentById(id))!;

  async function assignmentStatus(
    id: string,
    responderId: string,
  ): Promise<string | undefined> {
    const { rows } = await db.query<{ status: string }>(
      `SELECT status FROM incident_responder_assignment
        WHERE incident_id = $1 AND responder_id = $2`,
      [id, responderId],
    );
    return rows[0]?.status;
  }

  async function peerStatus(
    id: string,
    peerId = PEER_ID,
  ): Promise<string | undefined> {
    const { rows } = await db.query<{ status: string }>(
      `SELECT status FROM incident_peer_response
        WHERE incident_id = $1 AND peer_driver_id = $2`,
      [id, peerId],
    );
    return rows[0]?.status;
  }

  /** Ensures the responder holds an offer, whatever the wave engine did. */
  async function offer(id: string, responderId: string): Promise<void> {
    if (await assignmentStatus(id, responderId)) return;
    await repo
      .createCenterAssignment(id, responderId, ADMIN_ID)
      .catch(async (error) => {
        if (!(await assignmentStatus(id, responderId))) throw error;
      });
  }

  const setAssignment = (id: string, responderId: string, status: string) =>
    db.query(
      `UPDATE incident_responder_assignment SET status = $3
        WHERE incident_id = $1 AND responder_id = $2`,
      [id, responderId, status],
    );

  async function created(overrides: Partial<CreateIncidentDto> = {}) {
    const id = await service.createIncident(
      { ...dto, ...overrides },
      DRIVER_ID,
    );
    await waitFor(
      async () => (await assignmentStatus(id, R1)) === 'OFFERED',
      'wave-1 offer for R1',
    );
    await waitFor(
      async () => (await peerStatus(id)) !== undefined,
      'peer notification',
    );
    return id;
  }

  async function claim(id: string, ...responderIds: string[]) {
    for (const responderId of responderIds) {
      await offer(id, responderId);
      await service.claimIncident(id, responderId);
    }
  }

  const arrive = (id: string, responderId: string) =>
    service.markArrived(
      id,
      responderId,
      ArrivalConfirmationMethod.MANUAL,
      responderId,
    );

  const resolve = (id: string, by = R1, outcome = IncidentOutcome.CONFIRMED) =>
    service.resolveIncident(id, outcome, by);

  const escalate = (id: string, by = R1) =>
    service.escalateIncident(
      id,
      CC_ID,
      EscalationReason.MANUAL_INTERVENTION,
      by,
    );

  /** Raw INSERT with overridable columns, for DB constraint tests. */
  function rawInsert(overrides: Record<string, unknown> = {}) {
    const values: Record<string, unknown> = {
      driver_id: DRIVER_ID,
      trigger_source: 'MANUAL_SOS',
      threat_type: 'COLLISION',
      threat_category: 'ASSIST',
      threat_level: 'CLEAR',
      severity: 'MINOR',
      ...overrides,
    };
    const columns = Object.keys(values);
    return db.query<{ id: string }>(
      `INSERT INTO incident (location, ${columns.join(', ')})
       VALUES (ST_SetSRID(ST_MakePoint(121.0, 14.6), 4326)::geography,
               ${columns.map((_, i) => `$${i + 1}`).join(', ')})
       RETURNING id`,
      Object.values(values),
    );
  }

  /**
   * Builds an incident at a target status, with a matching assignment row
   * for the claimant (authorization reads the assignment table).
   */
  async function at(
    target: Target,
    opts: {
      category?: 'ASSIST' | 'DE_ESCALATABLE' | 'HAZARD';
      claimant?: string;
      severity?: string;
      verified?: boolean;
    } = {},
  ): Promise<string> {
    const category = opts.category ?? 'ASSIST';
    const claimant = opts.claimant ?? R1;
    const { rows } = await rawInsert({
      threat_category: category,
      threat_type: category === 'HAZARD' ? 'GUN' : 'COLLISION',
      threat_level: category === 'ASSIST' ? 'CLEAR' : 'ACTIVE_THREAT',
      severity: opts.severity ?? 'MINOR',
    });
    const id = rows[0].id;
    const move = (status: string) =>
      db.query(`UPDATE incident SET status = $2 WHERE id = $1`, [id, status]);

    if (target === 'DETECTED') return id;
    await move('DISPATCHING');
    if (target === 'DISPATCHING') return id;

    await repo.createCenterAssignment(id, claimant, ADMIN_ID);
    await db.query(
      `UPDATE incident SET status='CLAIMED', claimed_by_id=$2, claimed_at=now()
        WHERE id=$1`,
      [id, claimant],
    );
    await setAssignment(id, claimant, 'CLAIMED');
    if (target === 'CLAIMED') return id;

    await move('EN_ROUTE');
    await setAssignment(id, claimant, 'EN_ROUTE');
    if (target === 'EN_ROUTE') return id;

    await move('ON_SCENE');
    await repo.markArrived(
      id,
      claimant,
      ArrivalConfirmationMethod.MANUAL,
      claimant,
    );
    if (opts.verified) {
      await db.query(
        `UPDATE incident SET verified_by_id=$2, verified_at=now() WHERE id=$1`,
        [id, claimant === R1 ? R2 : R1],
      );
    }
    if (target === 'ON_SCENE') return id;

    await move('AWAITING_VERIFICATION');
    if (target === 'AWAITING_VERIFICATION') return id;
    await move('ESCALATED');
    return id;
  }

  /** updated_at is trigger-maintained, so user triggers are paused. */
  async function backdate(id: string): Promise<void> {
    await db.query(`ALTER TABLE incident DISABLE TRIGGER USER`);
    try {
      await db.query(
        `UPDATE incident SET updated_at = now() - INTERVAL '11 minutes'
          WHERE id = $1`,
        [id],
      );
    } finally {
      await db.query(`ALTER TABLE incident ENABLE TRIGGER USER`);
    }
  }

  // =======================================================================
  describe('createIncident', () => {
    test('persists a DETECTED incident', async () => {
      const id = await service.createIncident(dto, DRIVER_ID);
      expect(await incident(id)).toMatchObject({
        driver_id: DRIVER_ID,
        status: IncidentStatus.DETECTED,
        threat_level: ThreatLevel.CLEAR,
        severity: IncidentSeverity.MINOR,
      });
    });

    test('non-ASSIST defaults to ACTIVE_THREAT', async () => {
      const id = await service.createIncident(
        {
          ...dto,
          threat_type: ThreatType.CONFRONTATION,
          threat_category: ThreatCategory.DE_ESCALATABLE,
        },
        DRIVER_ID,
      );
      expect((await incident(id)).threat_level).toBe(ThreatLevel.ACTIVE_THREAT);
    });

    test('emits incident.created with the full driver payload', async () => {
      const captured = new Promise<IncidentCreatedEvent>((r) =>
        events.once(IncidentEvents.CREATED, r),
      );
      await service.createIncident(dto, DRIVER_ID);
      const event = await captured;
      expect(event.driver).toMatchObject({
        user_id: DRIVER_ID,
        visibility: 'full',
        plate_number: 'ABC 1234',
      });
      expect(event.claimedById).toBeNull();
    });

    test.each([
      ['GUN as ASSIST', { threat_type: ThreatType.GUN }, /GUN and BLADE/],
      ['BLADE as ASSIST', { threat_type: ThreatType.BLADE }, /GUN and BLADE/],
      [
        'CONFRONTATION as ASSIST',
        { threat_type: ThreatType.CONFRONTATION },
        /CONFRONTATION/,
      ],
      [
        'EDGE_AI without confidence',
        { trigger_source: TriggerSource.EDGE_AI },
        /confidence_level/,
      ],
    ])('rejects %s', async (_name, overrides, message) => {
      await expect(
        service.createIncident({ ...dto, ...overrides }, DRIVER_ID),
      ).rejects.toThrow(message);
    });

    test('rejects a missing driver', async () => {
      await expect(service.createIncident(dto, null)).rejects.toThrow(
        /which rider/,
      );
    });
  });

  // =======================================================================
  describe('DB constraints', () => {
    test.each([
      [{ status: 'RESOLVED', outcome: 'confirmed' }, /must be created in/],
      [
        { threat_type: 'GUN', threat_level: 'ACTIVE_THREAT' },
        /chck_incident_weapon_is_hazard/,
      ],
      [
        { threat_type: 'CONFRONTATION' },
        /chck_incident_confrontation_not_assist/,
      ],
      [{ trigger_source: 'EDGE_AI' }, /chck_incident_edge_ai_confidence/],
      [
        { trigger_source: 'EDGE_AI', confidence_level: 1.5 },
        /chck_incident_confidence_range/,
      ],
      [{ driver_id: null }, /chck_incident_driver_required/],
      [{ evidence: '[{}]' }, /chck_incident_evidence_valid/],
      [{ evidence: '[{"key": ""}]' }, /chck_incident_evidence_valid/],
    ])('rejects %o', async (overrides, message) => {
      await expect(rawInsert(overrides)).rejects.toThrow(message);
    });

    test.each([
      { driver_id: null, trigger_source: 'CENTER_MANUAL' },
      { evidence: '[{"key": "a.mp4"}, {"url": "https://x/y.jpg"}]' },
    ])('accepts %o', async (overrides) => {
      expect((await rawInsert(overrides)).rows[0]?.id).toBeDefined();
    });
  });

  // =======================================================================
  describe('lifecycle guard', () => {
    const move = (id: string, status: string) =>
      db.query(`UPDATE incident SET status = $2 WHERE id = $1`, [id, status]);

    test.each([
      ['DETECTED', 'ON_SCENE'],
      ['DISPATCHING', 'EN_ROUTE'],
    ] as const)('rejects %s -> %s', async (from, to) => {
      await expect(move(await at(from), to)).rejects.toThrow(
        /illegal incident status transition/,
      );
    });

    test('rejects leaving RESOLVED', async () => {
      const id = await at('ON_SCENE');
      await resolve(id);
      await expect(move(id, 'CLAIMED')).rejects.toThrow(/illegal incident/);
    });

    test('stamps on_scene_at and resolved_at', async () => {
      const id = await at('EN_ROUTE');
      await arrive(id, R1);
      expect((await incident(id)).on_scene_at).toBeInstanceOf(Date);
      await resolve(id);
      expect((await incident(id)).resolved_at).toBeInstanceOf(Date);
    });

    test('rejects CLAIMED without claimed_by_id', async () => {
      await expect(move(await at('DISPATCHING'), 'CLAIMED')).rejects.toThrow(
        /chck_incident_claim_consistency/,
      );
    });

    test('releasing to DISPATCHING clears the claim', async () => {
      const id = await at('CLAIMED');
      await move(id, 'DISPATCHING');
      expect(await incident(id)).toMatchObject({
        claimed_by_id: null,
        claimed_at: null,
        on_scene_at: null,
      });
      expect(await assignmentStatus(id, R1)).toBe('STOOD_DOWN');
    });
  });

  // =======================================================================
  describe('dispatch waves', () => {
    const insert = (id: string, radius: number) =>
      db.query(
        `INSERT INTO incident_dispatch_wave
           (incident_id, wave_number, radius_meters) VALUES ($1, 1, $2)`,
        [id, radius],
      );

    test('first wave promotes DETECTED to DISPATCHING', async () => {
      const id = await at('DETECTED');
      await insert(id, 1000);
      expect((await incident(id)).status).toBe(IncidentStatus.DISPATCHING);
    });

    test.each([500, 15000])('rejects radius %d', async (radius) => {
      await expect(insert(await at('DETECTED'), radius)).rejects.toThrow(
        /chck_wave_radius_range/,
      );
    });

    test('accepts 10000 and numbers waves in order', async () => {
      const id = await at('DISPATCHING');
      for (const radius of [1000, 4000, 10000]) {
        await repo.createDispatchWave(id, radius);
      }
      const { rows } = await db.query<{ wave_number: number }>(
        `SELECT wave_number FROM incident_dispatch_wave
          WHERE incident_id = $1 ORDER BY wave_number`,
        [id],
      );
      expect(rows.map((r) => r.wave_number)).toEqual([1, 2, 3]);
    });
  });

  // =======================================================================
  describe('multi-claim', () => {
    test('first claim stamps the lead', async () => {
      const id = await created();
      await claim(id, R1);
      expect(await incident(id)).toMatchObject({
        status: IncidentStatus.CLAIMED,
        claimed_by_id: R1,
      });
      expect((await incident(id)).claimed_at).toBeInstanceOf(Date);
    });

    test('other offers stay open and the lead does not change', async () => {
      const id = await created();
      await offer(id, R2);
      await claim(id, R1);
      expect(await assignmentStatus(id, R2)).toBe('OFFERED');
      await claim(id, R2);
      expect((await incident(id)).claimed_by_id).toBe(R1);
    });

    test('a fourth claim is rejected', async () => {
      const id = await created();
      await claim(id, R1, R2, R3);
      await expect(claim(id, R4)).rejects.toThrow(/3 active claimants/);
      expect(await assignmentStatus(id, R4)).toBe('OFFERED');
    });

    test('the DB trigger enforces the cap on raw updates', async () => {
      const id = await created();
      await claim(id, R1, R2, R3);
      await offer(id, R4);
      await expect(setAssignment(id, R4, 'CLAIMED')).rejects.toThrow(
        /already has 3 active claimants/,
      );
    });

    test('concurrent claims: exactly three of four win', async () => {
      const id = await created();
      for (const r of RESPONDERS) await offer(id, r);
      const results = await Promise.allSettled(
        RESPONDERS.map((r) => service.claimIncident(id, r)),
      );
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
      expect(await repo.getActiveResponderIdsOnIncident(id)).toHaveLength(3);
    });

    test('rejects a repeat claim and a never-offered user', async () => {
      const id = await created();
      await claim(id, R1);
      for (const user of [R1, ADMIN_ID]) {
        await expect(service.claimIncident(id, user)).rejects.toThrow(
          /no longer open/,
        );
      }
    });

    test('emits status_changed with every claimant', async () => {
      const id = await created();
      await claim(id, R1);
      const captured = new Promise<IncidentStatusChangedEvent>((r) =>
        events.once(IncidentEvents.STATUS_CHANGED, r),
      );
      await claim(id, R2);
      const event = await captured;
      expect(event.claimants?.map((c) => c.user_id).sort()).toEqual(
        [R1, R2].sort(),
      );
      expect(event.responder?.user_id).toBe(R1);
    });

    test('lead stand-down rotates and the status aggregates', async () => {
      const id = await created();
      await claim(id, R1, R2);
      await service.markEnRoute(id, R1);
      expect((await incident(id)).status).toBe(IncidentStatus.EN_ROUTE);
      await service.standDown(id, R1);
      expect(await incident(id)).toMatchObject({
        status: IncidentStatus.CLAIMED,
        claimed_by_id: R2,
      });
      await service.standDown(id, R2);
      expect((await incident(id)).status).toBe(IncidentStatus.DISPATCHING);
    });

    test('a stood-down slot can be refilled', async () => {
      const id = await created();
      await claim(id, R1, R2, R3);
      await service.standDown(id, R2);
      await expect(claim(id, R4)).resolves.toBeUndefined();
    });
  });

  // =======================================================================
  describe('movement', () => {
    test('en route requires a claim', async () => {
      const id = await created();
      await expect(service.markEnRoute(id, R1)).rejects.toThrow(
        /after claiming/,
      );
    });

    test.each([
      ['too far', () => redis.update(R1, 'responder', FAR), /within 30m/],
      ['no fix', () => redis.remove(R1, 'responder'), /No fresh GPS fix/],
    ])('GPS arrival fails: %s', async (_name, setup, message) => {
      const id = await at('EN_ROUTE');
      await setup();
      await expect(
        service.markArrived(id, R1, ArrivalConfirmationMethod.GPS, null),
      ).rejects.toThrow(message);
      expect((await incident(id)).status).toBe(IncidentStatus.EN_ROUTE);
    });

    test('GPS arrival succeeds on site', async () => {
      const id = await at('EN_ROUTE');
      await service.markArrived(id, R1, ArrivalConfirmationMethod.GPS, null);
      expect((await incident(id)).status).toBe(IncidentStatus.ON_SCENE);
    });

    test('cannot stand down after arriving or without a claim', async () => {
      const id = await at('ON_SCENE');
      for (const r of [R1, R2]) {
        await expect(service.standDown(id, r)).rejects.toThrow(
          /only stand down before arriving/,
        );
      }
    });
  });

  // =======================================================================
  describe('tracking', () => {
    test('an en-route lead stays live after another arrives', async () => {
      const id = await created();
      await claim(id, R1, R2);
      await service.markEnRoute(id, R1);
      await arrive(id, R2);
      await redis.update(R1, 'responder', FAR);
      const result = await tracking.computeTracking(id);
      expect(result).toMatchObject({ responder_id: R1, is_live: true });
      expect(result?.distance_meters).toBeGreaterThan(30);
    });

    test('an arrived lead has zero ETA', async () => {
      const id = await at('ON_SCENE');
      expect(await tracking.computeTracking(id)).toMatchObject({
        eta_seconds: 0,
        is_live: false,
      });
    });

    test('a GPS ping updates a non-lead claimant', async () => {
      const id = await created();
      await claim(id, R1, R2);
      const updates: IncidentTrackingUpdatedEvent[] = [];
      const listener = (event: IncidentTrackingUpdatedEvent) => {
        updates.push(event);
      };
      events.on(IncidentEvents.TRACKING_UPDATED, listener);
      try {
        await redis.update(R2, 'responder', FAR);
        await waitFor(
          () =>
            updates.some((e) => e.incidentId === id && e.responderId === R2),
          'tracking update for R2',
        );
      } finally {
        events.off(IncidentEvents.TRACKING_UPDATED, listener);
      }
    });
  });

  // =======================================================================
  describe('verification', () => {
    test('an arrived claimant can request it', async () => {
      const id = await at('ON_SCENE');
      await service.requestVerification(id, R1);
      expect((await incident(id)).status).toBe(
        IncidentStatus.AWAITING_VERIFICATION,
      );
    });

    test('an unarrived claimant cannot request it', async () => {
      const id = await created();
      await claim(id, R1, R2);
      await arrive(id, R1);
      await expect(service.requestVerification(id, R2)).rejects.toThrow(
        /arrived responder/,
      );
    });

    test('no active claimant can verify, lead or not', async () => {
      const id = await created({
        threat_type: ThreatType.GUN,
        threat_category: ThreatCategory.HAZARD,
      });
      await claim(id, R1, R2);
      await arrive(id, R1);
      await service.requestVerification(id, R1);
      for (const r of [R1, R2]) {
        await expect(service.verifyIncident(id, r)).rejects.toThrow(
          /actively responding/,
        );
        await expect(
          db.query(
            `UPDATE incident SET verified_by_id=$2, verified_at=now()
              WHERE id=$1`,
            [id, r],
          ),
        ).rejects.toThrow(/active claimant|verifier_not_claimant/);
      }
    });

    test.each([R2, ADMIN_ID, SUPER_ID])('%s can verify', async (verifier) => {
      const id = await at('AWAITING_VERIFICATION', { category: 'HAZARD' });
      await service.verifyIncident(id, verifier, 'ok');
      expect(await incident(id)).toMatchObject({
        verified_by_id: verifier,
        verification_notes: 'ok',
      });
    });

    test.each([
      [DRIVER_ID, 'AWAITING_VERIFICATION', /Only a responder/],
      [R2, 'ON_SCENE', /not waiting for verification/],
    ] as const)('%s cannot verify at %s', async (user, target, message) => {
      const id = await at(target, { category: 'HAZARD' });
      await expect(service.verifyIncident(id, user)).rejects.toThrow(message);
    });

    test('verified_at without verified_by_id is rejected', async () => {
      const id = await at('ON_SCENE', { category: 'HAZARD' });
      await expect(
        db.query(`UPDATE incident SET verified_at=now() WHERE id=$1`, [id]),
      ).rejects.toThrow(/chck_incident_verification_pair/);
    });
  });

  // =======================================================================
  describe('resolve', () => {
    test.each([R1, ADMIN_ID, SUPER_ID])('%s can resolve', async (user) => {
      const id = await at('ON_SCENE');
      await resolve(id, user);
      expect(await incident(id)).toMatchObject({
        status: IncidentStatus.RESOLVED,
        resolved_by_id: user,
      });
    });

    test('a non-lead claimant can resolve', async () => {
      const id = await created();
      await claim(id, R1, R2);
      await arrive(id, R1);
      await expect(resolve(id, R2)).resolves.toBeUndefined();
      expect(await peerStatus(id)).toBe('stood_down');
    });

    test('an en_route peer is stood down', async () => {
      const id = await created();
      await service.recordPeerResponse(
        id,
        PEER_ID,
        PeerResponseStatus.EN_ROUTE,
      );
      await claim(id, R1);
      await arrive(id, R1);
      await resolve(id);
      expect(await peerStatus(id)).toBe('stood_down');
    });

    test('a non-claimant cannot resolve', async () => {
      await expect(resolve(await at('ON_SCENE'), R2)).rejects.toThrow(
        /Only an active claimant/,
      );
    });

    test('needs a real outcome', async () => {
      await expect(
        resolve(await at('ON_SCENE'), R1, IncidentOutcome.UNRESOLVED),
      ).rejects.toThrow(/real outcome/);
    });

    test('a HAZARD needs verification', async () => {
      const id = await at('ON_SCENE', { category: 'HAZARD' });
      await expect(resolve(id)).rejects.toThrow(/verification/);
      const verified = await at('ON_SCENE', {
        category: 'HAZARD',
        verified: true,
      });
      await expect(resolve(verified)).resolves.toBeUndefined();
    });

    test('the DB safety gate blocks an unverified HAZARD', async () => {
      const id = await at('ON_SCENE', { category: 'HAZARD' });
      await expect(
        db.query(
          `UPDATE incident SET status='RESOLVED', outcome='confirmed',
                  resolved_by_id=$2 WHERE id=$1`,
          [id, R1],
        ),
      ).rejects.toThrow(/chck_incident_resolution_safety_gate/);
    });
  });

  // =======================================================================
  describe('cancel', () => {
    test('stands down every claimant and peer', async () => {
      const id = await created();
      await claim(id, R1, R2);
      await service.cancelIncident(id, DRIVER_ID);
      expect((await incident(id)).cancelled_at).toBeInstanceOf(Date);
      expect(await assignmentStatus(id, R1)).toBe('STOOD_DOWN');
      expect(await assignmentStatus(id, R2)).toBe('STOOD_DOWN');
      expect(await peerStatus(id)).toBe('stood_down');
    });

    test('rejects a closed incident', async () => {
      const id = await at('ON_SCENE');
      await resolve(id);
      await expect(service.cancelIncident(id, R1)).rejects.toThrow(
        /already closed/,
      );
    });
  });

  // =======================================================================
  describe('threat level and severity', () => {
    const level = (id: string, by: string, to = ThreatLevel.DE_ESCALATED) =>
      service.updateThreatLevel(id, to, by);
    const severity = (id: string, by: string) =>
      service.updateSeverity(id, IncidentSeverity.SERIOUS, by);

    test('a claimant can update both', async () => {
      const id = await at('CLAIMED', { category: 'DE_ESCALATABLE' });
      await level(id, R1);
      await severity(id, R1);
      expect(await incident(id)).toMatchObject({
        threat_level: ThreatLevel.DE_ESCALATED,
        severity: IncidentSeverity.SERIOUS,
      });
    });

    test('a non-claimant can update neither', async () => {
      const id = await at('CLAIMED', { category: 'DE_ESCALATABLE' });
      await expect(level(id, R2)).rejects.toThrow(/Only an active claimant/);
      await expect(severity(id, R2)).rejects.toThrow(/Only an active claimant/);
    });

    test('a closed incident cannot be updated', async () => {
      const id = await at('ON_SCENE');
      await resolve(id);
      await expect(level(id, R1, ThreatLevel.ACTIVE_THREAT)).rejects.toThrow(
        /already closed/,
      );
      await expect(severity(id, R1)).rejects.toThrow(/already closed/);
    });

    test.each([ThreatLevel.ACTIVE_THREAT, ThreatLevel.DE_ESCALATED])(
      'peers stay committed when the level becomes %s',
      async (to) => {
        const id = await at('CLAIMED');
        await db.query(
          `INSERT INTO incident_peer_response
             (incident_id, peer_driver_id, status, responded_at)
           VALUES ($1, $2, 'en_route', now())`,
          [id, PEER_ID],
        );
        await level(id, R1, to);
        expect(await peerStatus(id)).toBe('en_route');
      },
    );
  });

  // =======================================================================
  describe('peers', () => {
    test('the victim is never notified and cannot respond', async () => {
      const id = await created();
      expect(await peerStatus(id)).toBe('notified');
      expect(await peerStatus(id, DRIVER_ID)).toBeUndefined();
      await expect(
        service.recordPeerResponse(
          id,
          DRIVER_ID,
          PeerResponseStatus.ACKNOWLEDGED,
        ),
      ).rejects.toThrow(/own incident/);
    });

    test.each([
      { severity: IncidentSeverity.UNKNOWN },
      {
        threat_type: ThreatType.GUN,
        threat_category: ThreatCategory.HAZARD,
      },
    ])('any incident is open to peers: %o', async (overrides) => {
      const id = await created(overrides);
      await expect(
        service.recordPeerResponse(id, PEER_ID, PeerResponseStatus.EN_ROUTE),
      ).resolves.toBeUndefined();
    });

    test('one physical commitment at a time', async () => {
      const first = await created();
      await service.recordPeerResponse(
        first,
        PEER_ID,
        PeerResponseStatus.EN_ROUTE,
      );
      const second = await created();
      await expect(
        service.recordPeerResponse(
          second,
          PEER_ID,
          PeerResponseStatus.EN_ROUTE,
        ),
      ).rejects.toThrow(/another incident/);
    });

    test('rejects a closed incident', async () => {
      const id = await at('ON_SCENE');
      await resolve(id);
      await expect(
        service.recordPeerResponse(
          id,
          PEER_ID,
          PeerResponseStatus.ACKNOWLEDGED,
        ),
      ).rejects.toThrow(/already closed/);
    });
  });

  // =======================================================================
  describe('escalation', () => {
    test('a claimant can escalate, once', async () => {
      const id = await created();
      await claim(id, R1);
      await expect(escalate(id)).resolves.toEqual(expect.any(String));
      expect((await incident(id)).status).toBe(IncidentStatus.ESCALATED);
      await expect(escalate(id)).rejects.toThrow(/already escalated/);
    });

    test('rejects a non-claimant and a resolved incident', async () => {
      const id = await at('ON_SCENE');
      await expect(escalate(id, R2)).rejects.toThrow(/Only an active claimant/);
      await resolve(id);
      await expect(escalate(id)).rejects.toThrow(/not found/);
    });

    test.each([
      ['arrived', IncidentStatus.ON_SCENE],
      ['en route', IncidentStatus.EN_ROUTE],
    ])(
      'a new claim after escalation follows a responder who is %s',
      async (state, expected) => {
        const id = await created();
        await claim(id, R1);
        if (state === 'arrived') await arrive(id, R1);
        else await service.markEnRoute(id, R1);
        await escalate(id);
        await claim(id, R2);
        expect((await incident(id)).status).toBe(expected);
      },
    );

    const sweep = (id: string) =>
      service.escalateIncident(id, CC_ID, EscalationReason.SLA_TIMEOUT, null);

    test('SLA escalates an unclaimed incident', async () => {
      const id = await at('DISPATCHING');
      await expect(sweep(id)).resolves.toEqual(expect.any(String));
    });

    test.each(['CLAIMED', 'EN_ROUTE'] as const)(
      'SLA escalates a stalled %s incident but not a fresh one',
      async (target) => {
        const id = await at(target);
        await expect(sweep(id)).rejects.toThrow(/cannot be escalated/);
        expect(await repo.findStalledClaims(600)).not.toContain(id);
        await backdate(id);
        expect(await repo.findStalledClaims(600)).toContain(id);
        await expect(sweep(id)).resolves.toEqual(expect.any(String));
      },
    );

    test('SLA ignores an old incident with an arrived responder', async () => {
      const id = await at('ON_SCENE');
      await backdate(id);
      await expect(sweep(id)).rejects.toThrow(/cannot be escalated/);
      expect(await repo.findStalledClaims(600)).not.toContain(id);
    });

    test('center assignment: escalated only, once per responder', async () => {
      await expect(
        service.assignResponderByCenter(await at('ON_SCENE'), R2, ADMIN_ID),
      ).rejects.toThrow(/Only escalated/);
      const id = await at('ESCALATED');
      const assign = () => service.assignResponderByCenter(id, R2, ADMIN_ID);
      await expect(assign()).resolves.toEqual(expect.any(String));
      await expect(assign()).rejects.toThrow(/already assigned/);
    });
  });

  // =======================================================================
  describe('reports', () => {
    const report = (id: string, by: string) =>
      service.createReport(
        {
          incident_id: id,
          summary: 'Summary',
          evidence_urls: [],
          status: 'draft',
        } as unknown as CreateIncidentReportDto,
        by,
      );
    const list = (id: string) =>
      service.listReports(
        { id, role: Role.RESPONDER, commandCenterId: CC_ID },
        {},
      );

    test('only the earliest claimant creates, once', async () => {
      const id = await created();
      await claim(id, R1, R2);
      await expect(report(id, R2)).rejects.toThrow(/earliest/);
      await report(id, R1);
      await expect(report(id, R1)).rejects.toThrow(/already exists/);
    });

    test('draft ownership moves when the reporter stands down', async () => {
      const id = await created();
      await claim(id, R1, R2);
      const reportId = await report(id, R1);
      await service.standDown(id, R1);
      const { rows } = await db.query<{ assigned_reporter_id: string }>(
        `SELECT assigned_reporter_id FROM incident_report WHERE id = $1`,
        [reportId],
      );
      expect(rows[0]?.assigned_reporter_id).toBe(R2);
    });

    test('lists and summaries are scoped to the responder', async () => {
      const id = await created();
      await claim(id, R1, R2);
      await report(id, R1);
      await service.standDown(id, R2);
      for (const allowed of [R1, R2]) {
        expect((await list(allowed)).total).toBe(1);
      }
      expect((await list(R3)).total).toBe(0);
      const summary = await service.getReportSummary(
        { id: R3, role: Role.RESPONDER, commandCenterId: CC_ID },
        {},
      );
      expect(summary.total).toBe(0);
    });
  });

  // =======================================================================
  describe('reads and visibility', () => {
    test('every claimant sees the full brief; bystander minimal', async () => {
      const id = await created();
      await claim(id, R1, R2);
      for (const r of [R1, R2]) {
        const view = await repo.findIncidentByIdForActor(id, r);
        expect(view?.driver?.plate_number).toBe('ABC 1234');
      }
      const view = await repo.findIncidentByIdForActor(id, R3);
      expect(view?.driver?.visibility).toBe('minimal');
      expect(view?.driver?.plate_number).toBeNull();
    });

    test('an empty audience masks rich fields', async () => {
      const set = (value: string) =>
        db.query(
          `UPDATE d_profile SET rich_data_audiences = $2::rich_data_audience[]
            WHERE user_id = $1`,
          [DRIVER_ID, value],
        );
      const id = await at('CLAIMED');
      await set('{}');
      try {
        const view = await repo.findIncidentByIdForActor(id, R1);
        expect(view?.driver?.plate_number).toBeNull();
      } finally {
        await set('{responder}');
      }
    });

    test('a driver gets no self-brief', async () => {
      const id = await at('DISPATCHING');
      const view = await repo.findIncidentByIdForActor(id, DRIVER_ID);
      expect(view?.driver).toBeNull();
    });

    test('room lookup covers each participant', async () => {
      const id = await created();
      await claim(id, R1, R2);
      for (const user of [DRIVER_ID, PEER_ID, R1, R2]) {
        expect(await repo.findActiveIncidentIdsForUser(user, null)).toContain(
          id,
        );
      }
      expect(await repo.findActiveIncidentIdsForUser(R3, null)).toEqual([]);
      await escalate(id);
      expect(
        await repo.findActiveIncidentIdsForUser(ADMIN_ID, CC_ID),
      ).toContain(id);
    });

    test('open incidents exclude resolved and other drivers', async () => {
      const open = await at('DISPATCHING');
      const done = await at('ON_SCENE');
      await resolve(done);
      const ids = (await repo.findOpenIncidentsByDriver(DRIVER_ID)).map(
        (i) => i.id,
      );
      expect(ids).toContain(open);
      expect(ids).not.toContain(done);
      expect(await repo.findOpenIncidentsByDriver(PEER_ID)).toEqual([]);
    });

    test.each([
      ['off duty responder', 'r_profile', 'availability', R2],
      ['off duty driver', 'd_profile', 'duty_status', PEER_ID],
    ])('duty filters drop an %s', async (_name, table, column, user) => {
      const set = (value: string) =>
        db.query(`UPDATE ${table} SET ${column} = $2 WHERE user_id = $1`, [
          user,
          value,
        ]);
      await set('off_duty');
      try {
        const active =
          table === 'r_profile'
            ? await repo.filterOnDutyResponders([R1, user])
            : await repo.filterOnDutyDrivers([DRIVER_ID, user]);
        expect(active).not.toContain(user);
        expect(active).toHaveLength(1);
      } finally {
        await set('on_duty');
      }
    });

    test.each([
      ['DETECTED', true],
      ['DISPATCHING', true],
      ['CLAIMED', false],
      ['EN_ROUTE', false],
      ['ON_SCENE', false],
    ] as const)('isIncidentUnclaimed(%s) = %s', async (target, expected) => {
      expect(await repo.isIncidentUnclaimed(await at(target))).toBe(expected);
    });

    test.each([
      [DRIVER_ID, 'driver', true],
      [R1, 'responder', true],
      [PEER_ID, 'driver', true],
      [SUPER_ID, 'super', true],
      [UNRELATED_ID, 'driver', false],
    ])('canUserViewIncident(%s, %s) = %s', async (user, role, allowed) => {
      const id = await created();
      expect(await repo.canUserViewIncident(id, user, role)).toBe(allowed);
    });

    test('the escalation center admin can view', async () => {
      const id = await at('CLAIMED');
      expect(await repo.canUserViewIncident(id, ADMIN_ID, 'admin')).toBe(false);
      await escalate(id);
      expect(await repo.canUserViewIncident(id, ADMIN_ID, 'admin')).toBe(true);
    });

    test('the timeline is ordered and complete', async () => {
      const id = await created();
      await claim(id, R1);
      await service.markEnRoute(id, R1);
      await arrive(id, R1);
      await resolve(id);
      const timeline = await repo.getIncidentTimeline(id);
      const times = timeline.map((e) => new Date(e.at).getTime());
      expect(times).toEqual([...times].sort((a, b) => a - b));
      expect(timeline.map((e) => e.kind)).toEqual(
        expect.arrayContaining([
          'incident_created',
          'responder_claimed',
          'responder_en_route',
          'responder_arrived',
          'incident_resolved',
        ]),
      );
    });
  });

  // =======================================================================
  describe('driver detail masking', () => {
    const setAudience = (audiences: string[]) =>
      db.query(
        `UPDATE d_profile SET rich_data_audiences = $2::rich_data_audience[]
          WHERE user_id = $1`,
        [DRIVER_ID, audiences],
      );

    afterEach(async () => {
      await setAudience(['responder']);
    });

    /** R1 claims, the peer is en route, and the incident is escalated. */
    async function scene(): Promise<string> {
      const id = await created();
      await service.recordPeerResponse(
        id,
        PEER_ID,
        PeerResponseStatus.EN_ROUTE,
      );
      await claim(id, R1);
      await escalate(id);
      return id;
    }

    function expectFull(driver: unknown) {
      expect(driver).toMatchObject({
        visibility: 'full',
        plate_number: 'ABC 1234',
        blood_type: 'O+',
        medical_conditions: 'None',
      });
    }

    function expectIdentification(driver: unknown) {
      expect(driver).toMatchObject({
        visibility: 'minimal',
        f_name: 'John',
        vehicle_model: 'Honda Click',
        vehicle_color: 'Black',
        m_number: null,
        blood_type: null,
        plate_number: null,
        date_of_birth: null,
        license_number: null,
        medical_conditions: null,
        emergency_contacts: null,
        service_id: null,
      });
    }

    const view = async (id: string, user: string) =>
      (await repo.findIncidentByIdForActor(id, user))?.driver;

    test.each([
      [[], []],
      [['responder'], [R1]],
      [['peer'], [PEER_ID]],
      [['admin'], [ADMIN_ID, SUPER_ID]],
      [['all'], [R1, PEER_ID, ADMIN_ID, SUPER_ID]],
    ])('REST: audience %j gives details to %j', async (audiences, allowed) => {
      const id = await scene();
      await setAudience(audiences);
      for (const user of [R1, R3, PEER_ID, ADMIN_ID, SUPER_ID]) {
        const driver = await view(id, user);
        if (allowed.includes(user)) expectFull(driver);
        else expectIdentification(driver);
      }
    });

    test('a changed preference applies to the next read', async () => {
      const id = await scene();
      expectFull(await view(id, R1));
      await setAudience([]);
      expectIdentification(await view(id, R1));
    });

    test('before committing or escalation there are no details', async () => {
      await setAudience(['all']);
      const id = await created();
      for (const user of [R1, PEER_ID, ADMIN_ID]) {
        expectIdentification(await view(id, user));
      }
      expectIdentification((await repo.findPendingOffers(R1))[0]?.driver);
      expectIdentification(
        (await repo.findOpenIncidentsByPeerDriver(PEER_ID))[0]?.driver,
      );
    });

    test('assignment lists follow the audience', async () => {
      const id = await created();
      await claim(id, R1);
      const lists = async () => [
        (await repo.findCurrentAssignment(R1))?.driver,
        (await repo.findUnresolvedIncidentsForResponder(R1))[0]?.driver,
        (await repo.findAssignmentHistory(R1, 10, 0))[0]?.driver,
      ];
      (await lists()).forEach(expectFull);
      await setAudience([]);
      (await lists()).forEach(expectIdentification);
    });

    test('a stood-down responder keeps history without details', async () => {
      await setAudience(['all']);
      const id = await created();
      await claim(id, R1);
      await service.standDown(id, R1);
      expectIdentification(
        (await repo.findAssignmentHistory(R1, 10, 0))[0]?.driver,
      );
    });

    test('the view policy reflects the preference and escalation', async () => {
      const id = await scene();
      await setAudience(['peer', 'admin']);
      await expect(repo.findDriverViewPolicy(id)).resolves.toEqual({
        audiences: ['peer', 'admin'],
        adminCenterIds: [CC_ID],
      });
    });
  });
});
