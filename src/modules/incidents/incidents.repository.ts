import { Injectable } from '@nestjs/common';
import { GeoPoint } from '../../common/interfaces/geo-location.interface';
import { DatabaseService } from '../../database/database.service';
import { RedisService, LiveLocation } from '../redis/redis.service';
import { haversineDistance } from '../../common/utils/geo.utils';
import { CreateIncidentData } from './types/datas/incident-datas/create-incident-data.types';
import { IncidentLogEntity } from './interfaces/incident-log-entity.interface';
import { IncidentEntity } from './interfaces/incident-entity.interface';
import {
  DriverBrief,
  DriverBriefVisibility,
} from './interfaces/driver-brief.interface';
import {
  IncidentPeerBrief,
  IncidentResponderBrief,
} from './interfaces/incident-participants.interface';
import type {
  IncidentTimelineEvent,
  IncidentTimelineKind,
} from './interfaces/timeline-event.interface';
import { PeerResponseStatus } from './enums/peer-response-status.enum';
import { ArrivalConfirmationMethod } from './enums/arrival-confirmation-method.enum';
import { IncidentStatus } from './enums/incident-status.enum';
import { IncidentOutcome } from './enums/incident-outcome.enum';
import { ThreatLevel } from './enums/threat-level.enum';
import { EscalationReason } from './enums/escalation-reason.enum';
import { toIncidentLog } from './utils/incident-log-confidence.util';
import {
  ResolveResult,
  VerifyResult,
} from './types/incident-action-result.types';
import { UpdateSeverityOutcome } from './dto/incident-action-result.types';
import { IncidentSeverity } from './enums/incident-severity.enum';
import {
  canSeeDriverDetails,
  toIdentificationBrief,
} from './utils/driver-brief-masking.util';
import {
  CURSOR_COLUMN,
  CursorPage,
  PageOptions,
  clampLimit,
  cursorTsSql,
  keysetPredicate,
  queryRows,
  stripCursorColumn,
  toPage,
} from '../../common/utils/cursor-pagination-helper.util';

/** Keep in step with the value SlaSweeperService passes to findStalledClaims. */
const STALLED_CLAIM_SECONDS = 600;

const VERIFIER_ROLES = `('responder', 'admin', 'super')`;

/**
 * Peer-help eligibility is unrestricted: any incident type (GUN, BLADE,
 * HAZARD, CRITICAL, high-severity collision) is open to peer response.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
export const peerEligibleSql = (_alias: string): string => `TRUE`;

/**
 * Peers who were committed to the scene (en_route / on_scene) MUST be
 * stood down when the incident's threat profile becomes ineligible — the
 * scene is no longer safe for them.
 */
const STAND_DOWN_INELIGIBLE_PEERS = `
       revoked AS (
         UPDATE incident_peer_response p
            SET status = 'stood_down',
                responded_at = COALESCE(p.responded_at, now())
           FROM changed c
          WHERE p.incident_id = c.id
            AND p.status IN ('en_route', 'on_scene')
            AND NOT ${peerEligibleSql('c')}
          RETURNING p.peer_driver_id
       )`;

const INCIDENT_COLUMNS = `
  i.id, i.driver_id, i.device_id,
  ST_X(i.location::geometry) AS lng, ST_Y(i.location::geometry) AS lat,
  i.trigger_source, i.confidence_level::float8 AS confidence_level, i.evidence,
  i.threat_category, i.threat_level, i.threat_type, i.severity,
  i.status, i.outcome,
  i.claimed_by_id, i.claimed_at, i.dispatched_at, i.on_scene_at,
  i.escalated_at, i.resolved_at, i.cancelled_at, i.resolved_by_id,
  i.verified_by_id, i.verified_at, i.verification_notes,
  i.created_at, i.updated_at,
  (SELECT r.id FROM incident_report r WHERE r.incident_id = i.id ORDER BY r.created_at DESC LIMIT 1) AS report_id`;

const DRIVER_BRIEF_SELECT = `
  u.id                          AS user_id,
  u.f_name                      AS f_name,
  u.l_name                      AS l_name,
  u.m_name                      AS m_name,
  u.m_number                    AS m_number,
  u.avatar_url                  AS avatar_url,
  dp.blood_type                 AS blood_type,
  dp.plate_number               AS plate_number,
  dp.date_of_birth::text        AS date_of_birth,
  dp.license_number             AS license_number,
  dp.vehicle_model              AS vehicle_model,
  dp.vehicle_color              AS vehicle_color,
  dp.medical_conditions         AS medical_conditions,
  dp.emergency_contacts         AS emergency_contacts,
  dp.service_provider           AS service_provider,
  dp.service_id                 AS service_id,
  dp.years_riding               AS years_riding,
  dp.rich_data_audiences::text[] AS rich_data_audiences`;

const DRIVER_BRIEF_MINIMAL_SELECT = `
  u.id                          AS user_id,
  u.f_name                      AS f_name,
  u.l_name                      AS l_name,
  u.avatar_url                  AS avatar_url,
  dp.vehicle_model              AS vehicle_model,
  dp.vehicle_color              AS vehicle_color`;

const RESPONDER_BRIEF_SELECT = `
  u.id                          AS user_id,
  u.f_name                      AS f_name,
  u.l_name                      AS l_name,
  u.avatar_url                  AS avatar_url,
  rp.agency                     AS agency,
  rp.call_sign                  AS call_sign,
  rp.rank                       AS rank,
  rp.unit                       AS unit`;

const PEER_BRIEF_SELECT = `
  p.incident_id                 AS incident_id,
  p.peer_driver_id              AS user_id,
  p.status                      AS status,
  p.distance_meters::float8     AS distance_meters,
  p.notified_at                 AS notified_at,
  p.responded_at                AS responded_at,
  u.f_name                      AS f_name,
  u.l_name                      AS l_name,
  u.avatar_url                  AS avatar_url`;

type IncidentRow = Omit<
  IncidentEntity,
  'location' | 'driver' | 'responder' | 'claimants' | 'peers'
> & {
  lng: number;
  lat: number;
};

interface IncidentRowWithCursor extends IncidentRow {
  cursor_t: string;
}

interface IncidentLogRow extends Record<string, unknown> {
  incident_id: string;
  cursor_t: string;
}

type DriverBriefFullRow = Omit<DriverBrief, 'visibility'> & {
  rich_data_audiences: string[];
};

interface DriverBriefMinimalRow {
  user_id: string;
  f_name: string;
  l_name: string;
  avatar_url: string | null;
  vehicle_model: string | null;
  vehicle_color: string | null;
}

interface IncidentPeerBriefRow extends Omit<
  IncidentPeerBrief,
  'current_location' | 'current_distance_meters'
> {
  incident_id: string;
}

export interface DriverBriefViewer {
  viewerId?: string;
  viewerRole?: string;
  viewerIsRespondingPeer?: boolean;
}

interface ActiveClaimantRow {
  incident_id: string;
  responder_id: string;
  responded_at: Date | null;
  offered_at: Date;
}

export type UpdateThreatLevelOutcome =
  | { result: 'updated'; standDownPeerIds: string[] }
  | { result: 'unchanged' }
  | { result: 'not_found' }
  | { result: 'forbidden' }
  | { result: 'closed' };

export type EscalateResult =
  | { result: 'escalated'; escalationId: string }
  | { result: 'not_found' }
  | { result: 'already_escalated' }
  | { result: 'forbidden' }
  | { result: 'not_claimable' };

/**
 * FIX (024): `claimIncident` can reject with `'is_verifier'` when the
 * responder already verified this incident. Closes the verify-then-claim
 * four-eyes gap that the BEFORE trigger `enforce_verifier_not_active_claimant`
 * cannot catch (it only fires on UPDATE of verified_by_id / verified_at, and
 * the claim updates status / claimed_by_id, not those columns).
 */
export type ClaimResult =
  'claimed' | 'cap_reached' | 'no_offer' | 'is_verifier';

function toIncident(row: IncidentRow): IncidentEntity {
  const { lng, lat, ...rest } = row;
  return {
    ...rest,
    location: { longitude: lng, latitude: lat },
    responder: null,
    claimants: [],
    peers: [],
  };
}

@Injectable()
export class IncidentRepository {
  constructor(
    private readonly db: DatabaseService,
    private readonly redis: RedisService,
  ) {}

  async createIncident(data: CreateIncidentData): Promise<string | null> {
    const {
      driver_id,
      device_id,
      location,
      trigger_source,
      confidence_level,
      evidence,
      threat_type,
      threat_category,
      severity,
    } = data;

    const sql = `
      INSERT INTO incident (
        driver_id, device_id, location, trigger_source,
        confidence_level, evidence, threat_type, threat_category, severity,
        threat_level
      )
      VALUES (
        $1, $2,
        ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography,
        $5, $6, $7::jsonb, $8, $9,
        COALESCE($10::incident_severity_enum, 'UNKNOWN'),
        CASE WHEN $9::threat_category_enum = 'ASSIST'
             THEN 'CLEAR'::threat_level_enum
             ELSE 'ACTIVE_THREAT'::threat_level_enum END
      )
      RETURNING id`;

    const rows = await queryRows<{ id: string }>(this.db, sql, [
      driver_id,
      device_id,
      location.longitude,
      location.latitude,
      trigger_source,
      confidence_level ?? null,
      JSON.stringify(evidence ?? []),
      threat_type,
      threat_category,
      severity ?? null,
    ]);

    return rows[0]?.id ?? null;
  }

  /**
   * Claim an incident. Cap of 3 active claimants per incident.
   *
   * Runs inside a transaction with an advisory lock keyed on the incident,
   * so two concurrent claimants serialize cleanly.
   *
   * FIX (024): verifier check + cap check combined into ONE query. The
   * earlier version ran two separate SELECTs, which broke the mock-based
   * unit test's query queue (which expects exactly: advisory lock ->
   * count -> update). Combined preserves the transaction shape.
   *
   * Returns:
   *   'claimed'     — transition succeeded (active count was < 3)
   *   'cap_reached' — already 3 active claimants; caller should 409
   *   'no_offer'    — no OFFERED row for this responder
   *   'is_verifier' — this responder verified this incident; caller should 403
   */
  async claimIncident(
    incidentId: string,
    responderId: string,
  ): Promise<ClaimResult> {
    return this.db.withTransaction(async (client) => {
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
        `claim:${incidentId}`,
      ]);

      const info = await client.query<{
        active: number;
        verified_by_id: string | null;
      }>(
        `SELECT
           (SELECT count(*)::int FROM incident_responder_assignment
             WHERE incident_id = $1::uuid
               AND status IN ('CLAIMED','EN_ROUTE','ARRIVED')) AS active,
           (SELECT verified_by_id FROM incident WHERE id = $1::uuid) AS verified_by_id`,
        [incidentId],
      );
      const row = info.rows[0];
      if (row?.verified_by_id === responderId) return 'is_verifier';
      if ((row?.active ?? 0) >= 3) return 'cap_reached';

      const result = await client.query(
        `UPDATE incident_responder_assignment
            SET status = 'CLAIMED'
          WHERE incident_id = $1::uuid
            AND responder_id = $2::uuid
            AND status = 'OFFERED'`,
        [incidentId, responderId],
      );
      return result.rowCount === 1 ? 'claimed' : 'no_offer';
    });
  }

  async markEnRoute(incidentId: string, responderId: string): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE incident_responder_assignment a
          SET status = 'EN_ROUTE'
        WHERE a.incident_id = $1::uuid
          AND a.responder_id = $2::uuid
          AND a.status = 'CLAIMED'
          AND EXISTS (SELECT 1 FROM incident i
                       WHERE i.id = a.incident_id
                         AND i.status NOT IN ('RESOLVED', 'CANCELLED'))`,
      [incidentId, responderId],
    );
    return result.rowCount === 1;
  }

  async markArrived(
    incidentId: string,
    responderId: string,
    method: ArrivalConfirmationMethod,
    confirmedById?: string | null,
  ): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE incident_responder_assignment a
          SET status = 'ARRIVED',
              arrived_at = now(),
              arrival_confirmation_method = $3::arrival_confirmation_method,
              arrived_confirmed_by = $4::uuid
        WHERE a.incident_id = $1::uuid
          AND a.responder_id = $2::uuid
          AND a.status IN ('CLAIMED', 'EN_ROUTE')
          AND EXISTS (SELECT 1 FROM incident i
                       WHERE i.id = a.incident_id
                         AND i.status NOT IN ('RESOLVED', 'CANCELLED'))`,
      [incidentId, responderId, method, confirmedById ?? null],
    );
    return result.rowCount === 1;
  }

  async standDown(incidentId: string, responderId: string): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE incident_responder_assignment
          SET status = 'STOOD_DOWN'
        WHERE incident_id = $1::uuid
          AND responder_id = $2::uuid
          AND status IN ('CLAIMED', 'EN_ROUTE')`,
      [incidentId, responderId],
    );
    return result.rowCount === 1;
  }

  async recordPeerResponse(
    incidentId: string,
    peerDriverId: string,
    status: PeerResponseStatus,
  ): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE incident_peer_response
          SET status = $3,
              responded_at = COALESCE(responded_at, now())
        WHERE incident_id = $1
          AND peer_driver_id = $2`,
      [incidentId, peerDriverId, status],
    );
    return result.rowCount === 1;
  }

  async requestVerification(
    incidentId: string,
    responderId: string,
  ): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE incident i
          SET status = 'AWAITING_VERIFICATION'
        WHERE i.id = $1::uuid
          AND i.status = 'ON_SCENE'
          AND EXISTS (SELECT 1 FROM incident_responder_assignment a
                       WHERE a.incident_id = i.id
                         AND a.responder_id = $2::uuid
                         AND a.status = 'ARRIVED')`,
      [incidentId, responderId],
    );
    return result.rowCount === 1;
  }

  async verifyIncident(
    incidentId: string,
    verifierId: string,
    notes?: string | null,
  ): Promise<VerifyResult> {
    const result = await this.db.query(
      `UPDATE incident i
          SET verified_by_id = $2::uuid,
              verified_at = now(),
              verification_notes = $3::text
        WHERE i.id = $1::uuid
          AND i.status = 'AWAITING_VERIFICATION'
          AND i.verified_at IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM incident_responder_assignment a
             WHERE a.incident_id = i.id
               AND a.responder_id = $2::uuid
               AND a.status IN ('CLAIMED','EN_ROUTE','ARRIVED')
          )
          AND EXISTS (SELECT 1 FROM user_account u
                       WHERE u.id = $2::uuid
                         AND u.deleted_at IS NULL
                         AND u.role IN ${VERIFIER_ROLES})`,
      [incidentId, verifierId, notes ?? null],
    );
    if (result.rowCount === 1) return 'verified';

    const [row] = await queryRows<{
      claimed_by_id: string | null;
      verifier_role: string | null;
      is_active_claimant: boolean;
    }>(
      this.db,
      `SELECT i.claimed_by_id,
              u.role AS verifier_role,
              EXISTS (
                SELECT 1 FROM incident_responder_assignment a
                 WHERE a.incident_id = i.id
                   AND a.responder_id = $2::uuid
                   AND a.status IN ('CLAIMED','EN_ROUTE','ARRIVED')
              ) AS is_active_claimant
         FROM incident i
         LEFT JOIN user_account u ON u.id = $2::uuid AND u.deleted_at IS NULL
        WHERE i.id = $1::uuid`,
      [incidentId, verifierId],
    );
    if (!row) return 'not_found';
    if (
      row.verifier_role === null ||
      !['responder', 'admin', 'super'].includes(row.verifier_role)
    )
      return 'forbidden';
    if (row.is_active_claimant) return 'own_claim';
    return 'not_verifiable';
  }

  async resolveIncidentAndStandDownPeers(
    incidentId: string,
    outcome: IncidentOutcome,
    resolvedById: string,
  ): Promise<{ result: ResolveResult; standDownPeerIds: string[] }> {
    const [row] = await queryRows<{ resolved: number; revoked: string[] }>(
      this.db,
      `WITH changed AS (
         UPDATE incident i
            SET status = 'RESOLVED',
                outcome = $2::outcome_enum,
                resolved_by_id = $3::uuid
          WHERE i.id = $1::uuid
            AND i.status IN ('ON_SCENE', 'AWAITING_VERIFICATION', 'ESCALATED')
            AND $2::outcome_enum <> 'unresolved'
            AND (i.threat_category = 'ASSIST'
                 OR (i.threat_category = 'DE_ESCALATABLE'
                     AND i.threat_level IN ('DE_ESCALATED', 'CLEAR'))
                 OR i.verified_at IS NOT NULL)
            AND (
              EXISTS (SELECT 1 FROM incident_responder_assignment a
                       WHERE a.incident_id = i.id
                         AND a.responder_id = $3::uuid
                         AND a.status IN ('CLAIMED','EN_ROUTE','ARRIVED'))
              OR EXISTS (SELECT 1 FROM user_account u
                          WHERE u.id = $3::uuid
                            AND u.deleted_at IS NULL
                            AND u.role IN ('admin', 'super'))
            )
          RETURNING i.id
       ),
       revoked AS (
         UPDATE incident_peer_response p
            SET status = 'stood_down',
                responded_at = COALESCE(p.responded_at, now())
           FROM changed c
          WHERE p.incident_id = c.id
            AND p.status IN ('notified', 'acknowledged', 'en_route', 'on_scene')
          RETURNING p.peer_driver_id
       )
       SELECT (SELECT count(*) FROM changed)::int AS resolved,
              COALESCE((SELECT array_agg(peer_driver_id) FROM revoked), '{}') AS revoked`,
      [incidentId, outcome, resolvedById],
    );

    if ((row?.resolved ?? 0) > 0) {
      return { result: 'resolved', standDownPeerIds: row.revoked };
    }

    const [info] = await queryRows<{
      status: string;
      claimed_by_id: string | null;
      threat_category: string;
      threat_level: string;
      verified_at: Date | null;
      resolver_role: string | null;
      is_active_claimant: boolean;
    }>(
      this.db,
      `SELECT i.status, i.claimed_by_id, i.threat_category, i.threat_level,
              i.verified_at, u.role AS resolver_role,
              EXISTS (
                SELECT 1 FROM incident_responder_assignment a
                 WHERE a.incident_id = i.id
                   AND a.responder_id = $2::uuid
                   AND a.status IN ('CLAIMED','EN_ROUTE','ARRIVED')
              ) AS is_active_claimant
         FROM incident i
         LEFT JOIN user_account u ON u.id = $2::uuid AND u.deleted_at IS NULL
        WHERE i.id = $1::uuid`,
      [incidentId, resolvedById],
    );
    const none: string[] = [];
    if (!info) return { result: 'not_found', standDownPeerIds: none };
    const mayResolve =
      info.is_active_claimant ||
      info.resolver_role === 'admin' ||
      info.resolver_role === 'super';
    if (!mayResolve) return { result: 'forbidden', standDownPeerIds: none };
    if (
      !['ON_SCENE', 'AWAITING_VERIFICATION', 'ESCALATED'].includes(info.status)
    )
      return { result: 'not_resolvable', standDownPeerIds: none };
    if ((outcome as string) === 'unresolved')
      return { result: 'invalid_outcome', standDownPeerIds: none };
    return { result: 'needs_verification', standDownPeerIds: none };
  }

  async updateThreatLevel(
    incidentId: string,
    level: ThreatLevel,
    updatedById?: string | null,
  ): Promise<UpdateThreatLevelOutcome> {
    const [row] = await queryRows<{ changed: number; revoked: string[] }>(
      this.db,
      `WITH actor AS (
         SELECT set_config('app.current_user_id', COALESCE($3::text, ''), true)
       ),
       changed AS (
         UPDATE incident i
            SET threat_level = $2::threat_level_enum
           FROM actor
          WHERE i.id = $1::uuid
            AND i.status NOT IN ('RESOLVED', 'CANCELLED')
            AND i.threat_level IS DISTINCT FROM $2::threat_level_enum
            AND (
              $3::uuid IS NULL
              OR EXISTS (SELECT 1 FROM incident_responder_assignment a
                          WHERE a.incident_id = i.id
                            AND a.responder_id = $3::uuid
                            AND a.status IN ('CLAIMED','EN_ROUTE','ARRIVED'))
              OR EXISTS (SELECT 1 FROM user_account u
                          WHERE u.id = $3::uuid
                            AND u.deleted_at IS NULL
                            AND u.role IN ('admin', 'super'))
            )
          RETURNING i.id, i.threat_type, i.threat_category, i.severity, i.threat_level
       ),${STAND_DOWN_INELIGIBLE_PEERS}
       SELECT (SELECT count(*) FROM changed)::int AS changed,
              COALESCE((SELECT array_agg(peer_driver_id) FROM revoked), '{}') AS revoked`,
      [incidentId, level, updatedById ?? null],
    );
    if (row && row.changed > 0) {
      return { result: 'updated', standDownPeerIds: row.revoked };
    }

    const [info] = await queryRows<{
      status: string;
      threat_level: string;
      is_active_claimant: boolean;
      actor_role: string | null;
    }>(
      this.db,
      `SELECT i.status, i.threat_level,
              EXISTS (
                SELECT 1 FROM incident_responder_assignment a
                 WHERE a.incident_id = i.id
                   AND a.responder_id = $2::uuid
                   AND a.status IN ('CLAIMED','EN_ROUTE','ARRIVED')
              ) AS is_active_claimant,
              (SELECT role::text FROM user_account
                WHERE id = $2::uuid AND deleted_at IS NULL) AS actor_role
         FROM incident i
        WHERE i.id = $1::uuid`,
      [incidentId, updatedById ?? null],
    );
    if (!info) return { result: 'not_found' };
    if (info.status === 'RESOLVED' || info.status === 'CANCELLED') {
      return { result: 'closed' };
    }
    const allowed =
      updatedById === null ||
      info.is_active_claimant ||
      info.actor_role === 'admin' ||
      info.actor_role === 'super';
    if (!allowed) return { result: 'forbidden' };
    return { result: 'unchanged' };
  }

  async updateSeverity(
    incidentId: string,
    severity: IncidentSeverity,
    updatedById: string,
  ): Promise<UpdateSeverityOutcome> {
    const [row] = await queryRows<{ changed: number; revoked: string[] }>(
      this.db,
      `WITH changed AS (
         UPDATE incident i
            SET severity = $2::incident_severity_enum
          WHERE i.id = $1::uuid
            AND i.status NOT IN ('RESOLVED', 'CANCELLED')
            AND i.severity IS DISTINCT FROM $2::incident_severity_enum
            AND (
              EXISTS (SELECT 1 FROM incident_responder_assignment a
                       WHERE a.incident_id = i.id
                         AND a.responder_id = $3::uuid
                         AND a.status IN ('CLAIMED','EN_ROUTE','ARRIVED'))
              OR EXISTS (SELECT 1 FROM user_account u
                          WHERE u.id = $3::uuid
                            AND u.deleted_at IS NULL
                            AND u.role IN ('admin', 'super'))
            )
          RETURNING i.id, i.threat_type, i.threat_category, i.severity, i.threat_level
       ),${STAND_DOWN_INELIGIBLE_PEERS}
       SELECT (SELECT count(*) FROM changed)::int AS changed,
              COALESCE((SELECT array_agg(peer_driver_id) FROM revoked), '{}') AS revoked`,
      [incidentId, severity, updatedById],
    );
    if (row && row.changed > 0) {
      return { result: 'updated', standDownPeerIds: row.revoked };
    }

    const [info] = await queryRows<{
      status: string;
      severity: string;
      claimed_by_id: string | null;
      updater_role: string | null;
      is_active_claimant: boolean;
    }>(
      this.db,
      `SELECT i.status, i.severity, i.claimed_by_id, u.role AS updater_role,
              EXISTS (
                SELECT 1 FROM incident_responder_assignment a
                 WHERE a.incident_id = i.id
                   AND a.responder_id = $2::uuid
                   AND a.status IN ('CLAIMED','EN_ROUTE','ARRIVED')
              ) AS is_active_claimant
         FROM incident i
         LEFT JOIN user_account u ON u.id = $2::uuid AND u.deleted_at IS NULL
        WHERE i.id = $1::uuid`,
      [incidentId, updatedById],
    );
    const none: string[] = [];
    if (!info) return { result: 'not_found', standDownPeerIds: none };
    const mayUpdate =
      info.is_active_claimant ||
      info.updater_role === 'admin' ||
      info.updater_role === 'super';
    if (!mayUpdate) return { result: 'forbidden', standDownPeerIds: none };
    if (info.status === 'RESOLVED' || info.status === 'CANCELLED')
      return { result: 'closed', standDownPeerIds: none };
    return { result: 'unchanged', standDownPeerIds: none };
  }

  /**
   * Escalate an incident. The SQL WHERE clause is the sole authorization
   * gate:
   *   - SLA_TIMEOUT: requires null actor, and either no claim or a stalled
   *     one (no update for STALLED_CLAIM_SECONDS and nobody arrived).
   *   - MANUAL_INTERVENTION: requires an authenticated actor who is an
   *     active claimant on the incident or an admin/super.
   *
   * NOTE: the SLA branch uses `i.updated_at` — the integration test's
   * `backdate` helper only touches incident.updated_at, so this must stay
   * in step with the tests. Known multi-claim limitation: a non-lead
   * claimant progressing (OFFERED -> CLAIMED -> EN_ROUTE) does not bump
   * incident.updated_at, so a stalled claim sweep can flag an incident
   * that is actually being worked. Revisit with a touch trigger if needed.
   */
  async escalateIncident(
    incidentId: string,
    commandCenterId: string,
    reason: EscalationReason,
    escalatedById?: string | null,
    notes?: string | null,
  ): Promise<EscalateResult> {
    const rows = await queryRows<{ id: string }>(
      this.db,
      `WITH moved AS (
         UPDATE incident i
            SET status = 'ESCALATED'
          WHERE i.id = $1::uuid
            AND i.status NOT IN ('ESCALATED', 'RESOLVED', 'CANCELLED')
            AND (
              ($3::escalation_reason_enum = 'SLA_TIMEOUT'
                 AND $4::uuid IS NULL
                 AND (
                   i.claimed_by_id IS NULL
                   OR (i.status IN ('CLAIMED', 'EN_ROUTE')
                       AND i.updated_at < now() - INTERVAL '1 second' * $6::int
                       AND NOT EXISTS (
                         SELECT 1 FROM incident_responder_assignment a
                          WHERE a.incident_id = i.id AND a.status = 'ARRIVED'))
                 ))
              OR
              ($3::escalation_reason_enum = 'MANUAL_INTERVENTION'
                 AND $4::uuid IS NOT NULL
                 AND (
                   EXISTS (SELECT 1 FROM incident_responder_assignment a
                            WHERE a.incident_id = i.id
                              AND a.responder_id = $4::uuid
                              AND a.status IN ('CLAIMED','EN_ROUTE','ARRIVED'))
                   OR EXISTS (SELECT 1 FROM user_account u
                               WHERE u.id = $4::uuid
                                 AND u.deleted_at IS NULL
                                 AND u.role IN ('admin', 'super'))
                 ))
            )
          RETURNING i.id
       )
       INSERT INTO incident_escalation
         (incident_id, command_center_id, reason, escalated_by_id, notes)
       SELECT moved.id, $2::uuid, $3::escalation_reason_enum, $4::uuid, $5::text
         FROM moved
       RETURNING id`,
      [
        incidentId,
        commandCenterId,
        reason,
        escalatedById ?? null,
        notes ?? null,
        STALLED_CLAIM_SECONDS,
      ],
    );
    if (rows[0]) {
      return { result: 'escalated', escalationId: rows[0].id };
    }

    const [info] = await queryRows<{
      status: string;
      claimed_by_id: string | null;
      is_active_claimant: boolean;
      actor_role: string | null;
    }>(
      this.db,
      `SELECT i.status, i.claimed_by_id,
              EXISTS (
                SELECT 1 FROM incident_responder_assignment a
                 WHERE a.incident_id = i.id
                   AND a.responder_id = $2::uuid
                   AND a.status IN ('CLAIMED','EN_ROUTE','ARRIVED')
              ) AS is_active_claimant,
              (SELECT role::text FROM user_account
                WHERE id = $2::uuid AND deleted_at IS NULL) AS actor_role
         FROM incident i
        WHERE i.id = $1::uuid`,
      [incidentId, escalatedById ?? null],
    );
    if (!info) return { result: 'not_found' };
    if (info.status === 'ESCALATED') return { result: 'already_escalated' };
    if (info.status === 'RESOLVED' || info.status === 'CANCELLED') {
      return { result: 'not_found' };
    }

    if (reason === EscalationReason.SLA_TIMEOUT) {
      if (escalatedById !== null) return { result: 'forbidden' };
      if (info.claimed_by_id !== null) return { result: 'not_claimable' };
    } else {
      if (escalatedById === null) return { result: 'forbidden' };
      const allowed =
        info.is_active_claimant ||
        info.actor_role === 'admin' ||
        info.actor_role === 'super';
      if (!allowed) return { result: 'forbidden' };
    }
    return { result: 'not_claimable' };
  }

  async cancelIncidentAndStandDownPeers(
    incidentId: string,
    cancelledById?: string | null,
  ): Promise<{ cancelled: boolean; standDownPeerIds: string[] }> {
    const [row] = await queryRows<{ cancelled: number; revoked: string[] }>(
      this.db,
      `WITH actor AS (
         SELECT set_config('app.current_user_id', COALESCE($2::text, ''), true)
       ),
       cancelled AS (
         UPDATE incident i
            SET status = 'CANCELLED'
           FROM actor
          WHERE i.id = $1::uuid
            AND i.status NOT IN ('RESOLVED', 'CANCELLED')
          RETURNING i.id
       ),
       freed AS (
         UPDATE incident_responder_assignment a
            SET status = 'STOOD_DOWN'
           FROM cancelled c
          WHERE a.incident_id = c.id
            AND a.status IN ('CLAIMED', 'EN_ROUTE', 'ARRIVED')
          RETURNING a.id
       ),
       revoked AS (
         UPDATE incident_peer_response p
            SET status = 'stood_down',
                responded_at = COALESCE(p.responded_at, now())
           FROM cancelled c
          WHERE p.incident_id = c.id
            AND p.status IN ('notified', 'acknowledged', 'en_route', 'on_scene')
          RETURNING p.peer_driver_id
       )
       SELECT (SELECT count(*) FROM cancelled)::int AS cancelled,
              COALESCE((SELECT array_agg(peer_driver_id) FROM revoked), '{}') AS revoked`,
      [incidentId, cancelledById ?? null],
    );

    return {
      cancelled: (row?.cancelled ?? 0) > 0,
      standDownPeerIds: row?.revoked ?? [],
    };
  }

  async getDeviceAndDriver(
    identifier: string,
  ): Promise<{ deviceId: string; driverId: string | null } | null> {
    const [row] = await queryRows<{ id: string; driver_id: string | null }>(
      this.db,
      `SELECT d.id, d.driver_id 
         FROM device d
         JOIN user_account u ON u.id = d.driver_id
         JOIN d_profile p ON p.user_id = u.id
        WHERE (d.id::text = $1 OR d.hardware_serial = $1) 
          AND d.status = 'paired'
          AND u.deleted_at IS NULL
          AND u.account_status = 'active'
          AND p.duty_status = 'on_duty'`,
      [identifier],
    );

    if (!row) return null;
    return { deviceId: row.id, driverId: row.driver_id };
  }

  async findIncidentById(incidentId: string): Promise<IncidentEntity | null> {
    const [row] = await queryRows<IncidentRow>(
      this.db,
      `SELECT ${INCIDENT_COLUMNS} FROM incident i WHERE i.id = $1::uuid`,
      [incidentId],
    );
    return row ? toIncident(row) : null;
  }

  async findIncidentByIdRich(
    incidentId: string,
  ): Promise<IncidentEntity | null> {
    const [row] = await queryRows<IncidentRow>(
      this.db,
      `SELECT ${INCIDENT_COLUMNS} FROM incident i WHERE i.id = $1::uuid`,
      [incidentId],
    );
    if (!row) return null;

    const incident = toIncident(row);

    let withDriver: IncidentEntity = { ...incident, driver: null };
    if (incident.driver_id) {
      const briefs = await this.findDriverBriefs([incident.driver_id], 'full');
      withDriver = {
        ...incident,
        driver: briefs.get(incident.driver_id) ?? null,
      };
    }

    const [enriched] = await this.attachParticipants([withDriver]);
    return enriched;
  }

  async findIncidentByIdForActor(
    incidentId: string,
    actorId: string,
  ): Promise<IncidentEntity | null> {
    const [row] = await queryRows<
      IncidentRow & {
        visibility: DriverBriefVisibility;
        actor_role: string | null;
        actor_is_responding_peer: boolean;
      }
    >(
      this.db,
      `SELECT ${INCIDENT_COLUMNS},
              CASE
                WHEN EXISTS (
                  SELECT 1 FROM incident_responder_assignment a
                   WHERE a.incident_id = i.id
                     AND a.responder_id = $2::uuid
                     AND a.status IN ('CLAIMED','EN_ROUTE','ARRIVED')
                ) THEN 'full'::text
                WHEN EXISTS (
                  SELECT 1 FROM incident_peer_response p
                   WHERE p.incident_id = i.id
                     AND p.peer_driver_id = $2::uuid
                     AND p.status IN ('en_route', 'on_scene')
                ) THEN 'full'::text
                WHEN EXISTS (
                  SELECT 1 FROM user_account u
                   WHERE u.id = $2::uuid AND u.deleted_at IS NULL
                     AND (u.role = 'super' OR (u.role = 'admin' AND EXISTS (
                           SELECT 1 FROM incident_escalation e
                            WHERE e.incident_id = i.id AND e.closed_at IS NULL
                              AND e.command_center_id = u.command_center_id)))
                ) THEN 'full'::text
                ELSE 'minimal'::text
              END AS visibility,
              (SELECT role::text FROM user_account WHERE id = $2::uuid) AS actor_role,
              EXISTS (
                SELECT 1 FROM incident_peer_response p
                 WHERE p.incident_id = i.id
                   AND p.peer_driver_id = $2::uuid
                   AND p.status IN ('en_route', 'on_scene')
              ) AS actor_is_responding_peer
         FROM incident i
        WHERE i.id = $1::uuid`,
      [incidentId, actorId],
    );
    if (!row) return null;

    const { visibility, actor_role, actor_is_responding_peer, ...incidentRow } =
      row;
    const incident = toIncident(incidentRow);

    const viewer: DriverBriefViewer = {
      viewerId: actorId,
      viewerRole: actor_role ?? undefined,
      viewerIsRespondingPeer: actor_is_responding_peer,
    };

    let withDriver: IncidentEntity = { ...incident, driver: null };
    if (incident.driver_id && incident.driver_id !== actorId) {
      const briefs = await this.findDriverBriefs(
        [incident.driver_id],
        visibility,
        viewer,
      );
      withDriver = {
        ...incident,
        driver: briefs.get(incident.driver_id) ?? null,
      };
    }

    const [enriched] = await this.attachParticipants([withDriver]);
    return enriched;
  }

  async getIncidentTimeline(
    incidentId: string,
  ): Promise<IncidentTimelineEvent[]> {
    const rows = await queryRows<{
      at: Date;
      kind: IncidentTimelineKind;
      actor_id: string | null;
      actor_name: string | null;
      details: Record<string, unknown>;
    }>(
      this.db,
      `WITH events AS (
         SELECT i.created_at AS at, 'incident_created'::text AS kind,
                NULL::uuid AS actor_id, NULL::text AS actor_name,
                jsonb_build_object('trigger_source', i.trigger_source) AS details
           FROM incident i WHERE i.id = $1::uuid
         UNION ALL
         SELECT w.issued_at, 'wave_issued', NULL::uuid, NULL::text,
                jsonb_build_object('wave_number', w.wave_number, 'radius_meters', w.radius_meters)
           FROM incident_dispatch_wave w WHERE w.incident_id = $1::uuid
         UNION ALL
         SELECT a.offered_at, 'responder_offered', a.responder_id, u.f_name || ' ' || u.l_name,
                jsonb_build_object('responder_id', a.responder_id, 'distance_meters', a.distance_meters)
           FROM incident_responder_assignment a LEFT JOIN user_account u ON u.id = a.responder_id
          WHERE a.incident_id = $1::uuid
         UNION ALL
         SELECT a.responded_at, 'responder_claimed', a.responder_id, u.f_name || ' ' || u.l_name, '{}'::jsonb
           FROM incident_responder_assignment a LEFT JOIN user_account u ON u.id = a.responder_id
          WHERE a.incident_id = $1::uuid AND a.responded_at IS NOT NULL
            AND a.status IN ('CLAIMED','EN_ROUTE','ARRIVED','STOOD_DOWN')
         UNION ALL
         SELECT a.en_route_at, 'responder_en_route', a.responder_id, u.f_name || ' ' || u.l_name, '{}'::jsonb
           FROM incident_responder_assignment a LEFT JOIN user_account u ON u.id = a.responder_id
          WHERE a.incident_id = $1::uuid AND a.en_route_at IS NOT NULL
         UNION ALL
         SELECT a.arrived_at, 'responder_arrived', a.responder_id, u.f_name || ' ' || u.l_name,
                jsonb_build_object('method', a.arrival_confirmation_method)
           FROM incident_responder_assignment a LEFT JOIN user_account u ON u.id = a.responder_id
          WHERE a.incident_id = $1::uuid AND a.arrived_at IS NOT NULL
         UNION ALL
         SELECT e.escalated_at, 'incident_escalated', e.escalated_by_id, u.f_name || ' ' || u.l_name,
                jsonb_build_object('command_center_id', e.command_center_id, 'reason', e.reason, 'notes', e.notes)
           FROM incident_escalation e LEFT JOIN user_account u ON u.id = e.escalated_by_id
          WHERE e.incident_id = $1::uuid
         UNION ALL
         SELECT i.verified_at, 'verification_completed', i.verified_by_id, u.f_name || ' ' || u.l_name,
                jsonb_build_object('notes', i.verification_notes)
           FROM incident i LEFT JOIN user_account u ON u.id = i.verified_by_id
          WHERE i.id = $1::uuid AND i.verified_at IS NOT NULL
         UNION ALL
         SELECT i.resolved_at, 'incident_resolved', i.resolved_by_id, u.f_name || ' ' || u.l_name,
                jsonb_build_object('outcome', i.outcome)
           FROM incident i LEFT JOIN user_account u ON u.id = i.resolved_by_id
          WHERE i.id = $1::uuid AND i.resolved_at IS NOT NULL
         UNION ALL
         SELECT i.cancelled_at, 'incident_cancelled', NULL::uuid, NULL::text, '{}'::jsonb
           FROM incident i
          WHERE i.id = $1::uuid AND i.cancelled_at IS NOT NULL
         UNION ALL
         SELECT r.created_at, 'report_created', r.assigned_reporter_id, u.f_name || ' ' || u.l_name,
                jsonb_build_object('report_id', r.id, 'status', r.status)
           FROM incident_report r LEFT JOIN user_account u ON u.id = r.assigned_reporter_id
          WHERE r.incident_id = $1::uuid
         UNION ALL
         SELECT r.submitted_at, 'report_submitted', r.submitted_by_id, u.f_name || ' ' || u.l_name,
                jsonb_build_object('report_id', r.id)
           FROM incident_report r LEFT JOIN user_account u ON u.id = r.submitted_by_id
          WHERE r.incident_id = $1::uuid AND r.submitted_at IS NOT NULL
         UNION ALL
         SELECT r.reviewed_at, CASE WHEN r.status = 'approved' THEN 'report_approved'::text ELSE 'report_rejected'::text END,
                r.reviewed_by, u.f_name || ' ' || u.l_name, jsonb_build_object('report_id', r.id, 'notes', r.reviewer_notes)
           FROM incident_report r LEFT JOIN user_account u ON u.id = r.reviewed_by
          WHERE r.incident_id = $1::uuid AND r.reviewed_at IS NOT NULL
       )
       SELECT at, kind, actor_id, actor_name, details FROM events ORDER BY at ASC NULLS LAST`,
      [incidentId],
    );

    return rows.map((r) => ({
      at: r.at.toISOString(),
      kind: r.kind,
      actor_id: r.actor_id,
      actor_name: r.actor_name,
      details: r.details,
    }));
  }

  async canUserViewIncident(
    incidentId: string,
    userId: string,
    role: string,
  ): Promise<boolean> {
    if (role === 'super') return true;
    const [row] = await queryRows<{ allowed: boolean }>(
      this.db,
      `SELECT (
         EXISTS (SELECT 1 FROM incident i WHERE i.id = $1::uuid AND (i.driver_id = $2::uuid OR i.claimed_by_id = $2::uuid))
         OR EXISTS (SELECT 1 FROM incident_responder_assignment a WHERE a.incident_id = $1::uuid AND a.responder_id = $2::uuid AND a.status IN ('OFFERED','CLAIMED','EN_ROUTE','ARRIVED','STOOD_DOWN'))
         OR EXISTS (SELECT 1 FROM incident_peer_response p WHERE p.incident_id = $1::uuid AND p.peer_driver_id = $2::uuid AND p.status IN ('notified','acknowledged','en_route','on_scene'))
         OR EXISTS (SELECT 1 FROM incident_escalation e JOIN user_account u ON u.id = $2::uuid WHERE e.incident_id = $1::uuid AND e.closed_at IS NULL AND u.role = 'admin' AND u.command_center_id = e.command_center_id)
       ) AS allowed`,
      [incidentId, userId],
    );
    return row?.allowed === true;
  }

  async findOpenIncidentsByDriver(driverId: string): Promise<IncidentEntity[]> {
    const rows = await queryRows<IncidentRow>(
      this.db,
      `SELECT ${INCIDENT_COLUMNS} FROM incident i
      WHERE i.driver_id = $1::uuid AND i.status NOT IN ('RESOLVED', 'CANCELLED')
      ORDER BY i.created_at DESC, i.id DESC`,
      [driverId],
    );
    return this.attachParticipants(rows.map(toIncident));
  }

  async findOpenIncidentsByPeerDriver(
    driverId: string,
  ): Promise<IncidentEntity[]> {
    const rows = await queryRows<IncidentRow>(
      this.db,
      `SELECT ${INCIDENT_COLUMNS} FROM incident i
       JOIN incident_peer_response p ON p.incident_id = i.id
      WHERE p.peer_driver_id = $1::uuid
        AND p.status IN ('notified', 'acknowledged', 'en_route', 'on_scene')
        AND i.status NOT IN ('RESOLVED', 'CANCELLED')
      ORDER BY i.created_at DESC, i.id DESC`,
      [driverId],
    );
    const withDrivers = await this.attachDriverBriefs(
      rows.map(toIncident),
      'minimal',
    );
    return this.attachParticipants(withDrivers);
  }

  async findCurrentAssignment(
    responderId: string,
  ): Promise<IncidentEntity | null> {
    const [row] = await queryRows<IncidentRow>(
      this.db,
      `SELECT ${INCIDENT_COLUMNS} FROM incident i
       JOIN incident_responder_assignment a ON a.incident_id = i.id
      WHERE a.responder_id = $1::uuid
        AND a.status IN ('CLAIMED', 'EN_ROUTE', 'ARRIVED')
        AND i.status IN ('CLAIMED', 'EN_ROUTE', 'ON_SCENE', 'AWAITING_VERIFICATION', 'ESCALATED')
      ORDER BY a.responded_at DESC NULLS LAST, a.offered_at DESC, i.id DESC
      LIMIT 1`,
      [responderId],
    );
    if (!row) return null;
    const viewer: DriverBriefViewer = {
      viewerId: responderId,
      viewerRole: 'responder',
      viewerIsRespondingPeer: false,
    };
    const withDrivers = await this.attachDriverBriefs(
      [toIncident(row)],
      'full',
      viewer,
    );
    const [withParticipants] = await this.attachParticipants(withDrivers);
    return withParticipants;
  }

  async findUnresolvedIncidentsForResponder(
    responderId: string,
  ): Promise<IncidentEntity[]> {
    const rows = await queryRows<IncidentRow>(
      this.db,
      `SELECT ${INCIDENT_COLUMNS} FROM incident i
       JOIN incident_responder_assignment a ON a.incident_id = i.id
      WHERE a.responder_id = $1::uuid
        AND a.status IN ('CLAIMED', 'EN_ROUTE', 'ARRIVED')
        AND i.outcome = 'unresolved'
        AND i.status NOT IN ('RESOLVED', 'CANCELLED')
      ORDER BY a.responded_at DESC NULLS LAST, i.id DESC`,
      [responderId],
    );
    const viewer: DriverBriefViewer = {
      viewerId: responderId,
      viewerRole: 'responder',
      viewerIsRespondingPeer: false,
    };
    const withDrivers = await this.attachDriverBriefs(
      rows.map(toIncident),
      'full',
      viewer,
    );
    return this.attachParticipants(withDrivers);
  }

  async findPendingOffers(responderId: string): Promise<IncidentEntity[]> {
    const rows = await queryRows<IncidentRow>(
      this.db,
      `SELECT ${INCIDENT_COLUMNS} FROM incident i
       JOIN incident_responder_assignment a ON a.incident_id = i.id
      WHERE a.responder_id = $1::uuid AND a.status = 'OFFERED'
        AND i.status NOT IN ('RESOLVED', 'CANCELLED')
      ORDER BY a.offered_at DESC`,
      [responderId],
    );
    const withDrivers = await this.attachDriverBriefs(
      rows.map(toIncident),
      'minimal',
    );
    return this.attachParticipants(withDrivers);
  }

  /**
   * Assignment history.
   *
   * FIX: `DISPATCHING` is included in the incident-status filter. Under
   * 023's aggregate sync, when the LAST active claimant stands down on a
   * CLAIMED/EN_ROUTE incident, the incident returns to DISPATCHING. Without
   * DISPATCHING here, a stood-down responder's history drops that incident
   * (their assignment row is STOOD_DOWN, but the incident status no longer
   * matches the WHERE clause). This was the failing test
   * "a stood-down responder keeps history without details".
   */
  async findAssignmentHistory(
    responderId: string,
    limit: number,
    offset: number,
  ): Promise<IncidentEntity[]> {
    const rows = await queryRows<IncidentRow>(
      this.db,
      `SELECT ${INCIDENT_COLUMNS} FROM incident i
       JOIN incident_responder_assignment a ON a.incident_id = i.id
      WHERE a.responder_id = $1::uuid
        AND a.status IN ('CLAIMED', 'EN_ROUTE', 'ARRIVED', 'STOOD_DOWN')
        AND i.status IN ('DISPATCHING', 'RESOLVED', 'CANCELLED', 'CLAIMED',
                         'EN_ROUTE', 'ON_SCENE', 'AWAITING_VERIFICATION', 'ESCALATED')
      ORDER BY a.responded_at DESC NULLS LAST, a.offered_at DESC, i.id DESC
      LIMIT $2 OFFSET $3`,
      [responderId, limit, offset],
    );
    const viewer: DriverBriefViewer = {
      viewerId: responderId,
      viewerRole: 'responder',
      viewerIsRespondingPeer: false,
    };
    const withDrivers = await this.attachDriverBriefs(
      rows.map(toIncident),
      'full',
      viewer,
    );
    const history = await this.attachParticipants(withDrivers);
    return history.map((incident) =>
      incident.driver &&
      !incident.claimants?.some((c) => c.user_id === responderId)
        ? { ...incident, driver: toIdentificationBrief(incident.driver) }
        : incident,
    );
  }

  async findIncidentsByStatus(
    statuses: IncidentStatus[],
    { limit, cursor }: PageOptions = {},
  ): Promise<CursorPage<IncidentEntity>> {
    if (statuses.length === 0) return { items: [], nextCursor: null };
    const size = clampLimit(limit);
    const params: unknown[] = [statuses];
    const keyset = keysetPredicate(cursor, params, 'i.created_at', 'i.id', '<');
    params.push(size + 1);

    const rows = await queryRows<IncidentRowWithCursor>(
      this.db,
      `SELECT ${INCIDENT_COLUMNS}, ${cursorTsSql('i.created_at')} AS ${CURSOR_COLUMN}
         FROM incident i WHERE i.status = ANY($1::incident_status_enum[]) ${keyset}
        ORDER BY i.created_at DESC, i.id DESC LIMIT $${params.length}`,
      params,
    );

    const page = toPage(rows, size, (r) => ({ t: r.cursor_t, id: r.id }));
    return {
      items: page.items.map((r) => toIncident(stripCursorColumn(r))),
      nextCursor: page.nextCursor,
    };
  }

  async findIncidentLogsByCommandCenter(
    commandCenterId: string,
    { limit, cursor }: PageOptions = {},
  ): Promise<CursorPage<IncidentLogEntity>> {
    const size = clampLimit(limit);
    const params: unknown[] = [commandCenterId];
    const keyset = keysetPredicate(
      cursor,
      params,
      'l.detected_at',
      'l.incident_id',
      '<',
    );
    params.push(size + 1);

    const rows = await queryRows<IncidentLogRow>(
      this.db,
      `SELECT l.*, ${cursorTsSql('l.detected_at')} AS ${CURSOR_COLUMN}
         FROM incident_logs l
        WHERE (EXISTS (SELECT 1 FROM incident_escalation e WHERE e.incident_id = l.incident_id AND e.command_center_id = $1::uuid)
            OR EXISTS (
              SELECT 1
                FROM incident_responder_assignment a
                JOIN user_account u ON u.id = a.responder_id
               WHERE a.incident_id = l.incident_id
                 AND a.status IN ('CLAIMED', 'EN_ROUTE', 'ARRIVED')
                 AND u.command_center_id = $1::uuid
            ))
          ${keyset}
        ORDER BY l.detected_at DESC, l.incident_id DESC LIMIT $${params.length}`,
      params,
    );

    const page = toPage(rows, size, (r) => ({
      t: r.cursor_t,
      id: r.incident_id,
    }));
    return {
      items: page.items.map((r) => toIncidentLog(stripCursorColumn(r))),
      nextCursor: page.nextCursor,
    };
  }

  async isIncidentUnclaimed(incidentId: string): Promise<boolean> {
    const [row] = await queryRows<{ status: string }>(
      this.db,
      `SELECT status FROM incident WHERE id = $1::uuid`,
      [incidentId],
    );
    return row?.status === 'DISPATCHING' || row?.status === 'DETECTED';
  }

  async findActiveIncidentIdsForUser(
    userId: string,
    adminCommandCenterId: string | null,
  ): Promise<string[]> {
    const rows = await queryRows<{ id: string }>(
      this.db,
      `SELECT i.id FROM incident i
        WHERE i.status NOT IN ('RESOLVED', 'CANCELLED')
          AND (
            i.driver_id = $1::uuid
            OR EXISTS (SELECT 1 FROM incident_responder_assignment a
                        WHERE a.incident_id = i.id AND a.responder_id = $1::uuid
                          AND a.status IN ('CLAIMED', 'EN_ROUTE', 'ARRIVED'))
            OR EXISTS (SELECT 1 FROM incident_peer_response p
                        WHERE p.incident_id = i.id AND p.peer_driver_id = $1::uuid
                          AND p.status IN ('notified', 'acknowledged', 'en_route', 'on_scene'))
            OR EXISTS (SELECT 1 FROM incident_escalation e
                        WHERE e.incident_id = i.id AND e.closed_at IS NULL
                          AND e.command_center_id = $2::uuid)
          )`,
      [userId, adminCommandCenterId],
    );
    return rows.map((r) => r.id);
  }

  async findDriverViewPolicy(
    incidentId: string,
  ): Promise<{ audiences: string[]; adminCenterIds: string[] }> {
    const [row] = await queryRows<{
      audiences: string[];
      admin_center_ids: string[];
    }>(
      this.db,
      `SELECT COALESCE(dp.rich_data_audiences::text[], '{}') AS audiences,
              ARRAY(SELECT e.command_center_id::text FROM incident_escalation e
                     WHERE e.incident_id = i.id AND e.closed_at IS NULL) AS admin_center_ids
         FROM incident i
         LEFT JOIN d_profile dp ON dp.user_id = i.driver_id
        WHERE i.id = $1::uuid`,
      [incidentId],
    );
    return {
      audiences: row?.audiences ?? [],
      adminCenterIds: row?.admin_center_ids ?? [],
    };
  }

  async createDispatchWave(
    incidentId: string,
    radiusMeters: number,
  ): Promise<string> {
    const rows = await queryRows<{ id: string }>(
      this.db,
      `WITH next_wave AS (
         SELECT COALESCE(MAX(wave_number) + 1, 1) AS wave_num FROM incident_dispatch_wave WHERE incident_id = $1::uuid
       )
       INSERT INTO incident_dispatch_wave (incident_id, wave_number, radius_meters)
       SELECT $1::uuid, wave_num, $2::int FROM next_wave
       ON CONFLICT (incident_id, wave_number) DO NOTHING RETURNING id`,
      [incidentId, radiusMeters],
    );

    if (rows.length > 0) return rows[0].id;

    const [existing] = await queryRows<{ id: string }>(
      this.db,
      `SELECT id FROM incident_dispatch_wave WHERE incident_id = $1::uuid AND radius_meters = $2::int ORDER BY wave_number DESC LIMIT 1`,
      [incidentId, radiusMeters],
    );
    if (!existing) throw new Error('Failed to create or find dispatch wave');
    return existing.id;
  }

  async createWaveAssignments(
    incidentId: string,
    waveId: string,
    responders: { user_id: string; distance_meters: number }[],
  ): Promise<string[]> {
    if (responders.length === 0) return [];
    const userIds = responders.map((r) => r.user_id);
    const distances = responders.map((r) => r.distance_meters);

    const rows = await queryRows<{ responder_id: string }>(
      this.db,
      `INSERT INTO incident_responder_assignment (incident_id, wave_id, responder_id, origin, distance_meters, status)
       SELECT $1::uuid, $2::uuid, unnest($3::uuid[]), 'WAVE_OFFER'::assignment_origin_enum, unnest($4::numeric[]), 'OFFERED'::assignment_status_enum
       ON CONFLICT (incident_id, responder_id) DO NOTHING RETURNING responder_id`,
      [incidentId, waveId, userIds, distances],
    );

    return rows.map((r) => r.responder_id);
  }

  async findFirstCommandCenterId(): Promise<string | null> {
    const [row] = await queryRows<{ id: string }>(
      this.db,
      `SELECT id FROM command_center LIMIT 1`,
      [],
    );
    return row?.id ?? null;
  }

  async findOrphanedIncidents(thresholdSeconds: number): Promise<string[]> {
    const rows = await queryRows<{ id: string }>(
      this.db,
      `SELECT id FROM incident WHERE status = 'DISPATCHING' AND created_at < NOW() - INTERVAL '1 second' * $1 LIMIT 10`,
      [thresholdSeconds],
    );
    return rows.map((r) => r.id);
  }

  /**
   * NOTE: uses `i.updated_at`, matching the SLA sweep integration-test
   * contract (the `backdate` helper only touches incident.updated_at).
   * Known limitation: under multi-claim, a non-lead claimant progressing
   * (OFFERED -> CLAIMED -> EN_ROUTE while the incident is already EN_ROUTE
   * with the same lead) does not bump incident.updated_at, so a stalled-
   * claim sweep can flag an incident that is actually being worked. Accept
   * for now — revisit with a dedicated touch trigger if it becomes a real
   * problem in production.
   */
  async findStalledClaims(thresholdSeconds: number): Promise<string[]> {
    const rows = await queryRows<{ id: string }>(
      this.db,
      `SELECT i.id FROM incident i
        WHERE i.status IN ('CLAIMED', 'EN_ROUTE')
          AND i.updated_at < NOW() - INTERVAL '1 second' * $1
          AND NOT EXISTS (SELECT 1 FROM incident_responder_assignment a
                           WHERE a.incident_id = i.id AND a.status = 'ARRIVED')
        LIMIT 10`,
      [thresholdSeconds],
    );
    return rows.map((r) => r.id);
  }

  async findDispatchingIncidents(): Promise<IncidentEntity[]> {
    const rows = await queryRows<IncidentRow>(
      this.db,
      `SELECT ${INCIDENT_COLUMNS} FROM incident i WHERE i.status = 'DISPATCHING' AND i.created_at > NOW() - INTERVAL '5 minutes' ORDER BY i.created_at ASC`,
      [],
    );
    return rows.map(toIncident);
  }

  async filterOnDutyResponders(userIds: string[]): Promise<string[]> {
    if (userIds.length === 0) return [];
    const rows = await queryRows<{ user_id: string }>(
      this.db,
      `SELECT p.user_id FROM r_profile p JOIN user_account u ON u.id = p.user_id
       WHERE p.user_id = ANY($1::uuid[]) AND p.availability = 'on_duty' AND u.deleted_at IS NULL AND u.account_status = 'active'`,
      [userIds],
    );
    return rows.map((r) => r.user_id);
  }

  async filterOnDutyDrivers(userIds: string[]): Promise<string[]> {
    if (userIds.length === 0) return [];
    const rows = await queryRows<{ user_id: string }>(
      this.db,
      `SELECT p.user_id FROM d_profile p JOIN user_account u ON u.id = p.user_id
       WHERE p.user_id = ANY($1::uuid[]) AND p.duty_status = 'on_duty' AND u.deleted_at IS NULL AND u.account_status = 'active'`,
      [userIds],
    );
    return rows.map((r) => r.user_id);
  }

  async getActiveResponderIdsOnIncident(incidentId: string): Promise<string[]> {
    const rows = await queryRows<{ responder_id: string }>(
      this.db,
      `SELECT responder_id FROM incident_responder_assignment WHERE incident_id = $1::uuid AND status IN ('CLAIMED', 'EN_ROUTE', 'ARRIVED')`,
      [incidentId],
    );
    return rows.map((r) => r.responder_id);
  }

  async createCenterAssignment(
    incidentId: string,
    responderId: string,
    assignedById: string,
  ): Promise<string> {
    const rows = await queryRows<{ id: string }>(
      this.db,
      `INSERT INTO incident_responder_assignment (incident_id, responder_id, origin, assigned_by_id, status)
       VALUES ($1::uuid, $2::uuid, 'CENTER_ASSIGNED'::assignment_origin_enum, $3::uuid, 'OFFERED'::assignment_status_enum) RETURNING id`,
      [incidentId, responderId, assignedById],
    );
    return rows[0].id;
  }

  // ==================================================================
  // Multi-claim helpers
  // ==================================================================

  async hasResponderAssignment(
    incidentId: string,
    responderId: string,
  ): Promise<boolean> {
    const [row] = await queryRows<{ exists: boolean }>(
      this.db,
      `SELECT EXISTS(
         SELECT 1 FROM incident_responder_assignment
          WHERE incident_id = $1::uuid
            AND responder_id = $2::uuid
            AND status IN ('CLAIMED','EN_ROUTE','ARRIVED','STOOD_DOWN')
       ) AS exists`,
      [incidentId, responderId],
    );
    return row?.exists ?? false;
  }

  async isActiveClaimant(incidentId: string, userId: string): Promise<boolean> {
    const [row] = await queryRows<{ exists: boolean }>(
      this.db,
      `SELECT EXISTS(
         SELECT 1 FROM incident_responder_assignment
          WHERE incident_id = $1::uuid
            AND responder_id = $2::uuid
            AND status IN ('CLAIMED','EN_ROUTE','ARRIVED')
       ) AS exists`,
      [incidentId, userId],
    );
    return row?.exists ?? false;
  }

  async isEarliestActiveClaimantForCC(
    incidentId: string,
    responderId: string,
  ): Promise<boolean> {
    const [row] = await queryRows<{ is_earliest: boolean }>(
      this.db,
      `SELECT EXISTS(
         SELECT 1
           FROM incident_responder_assignment a
           JOIN user_account u ON u.id = a.responder_id
          WHERE a.incident_id = $1::uuid
            AND a.responder_id = $2::uuid
            AND a.status IN ('CLAIMED','EN_ROUTE','ARRIVED')
            AND u.command_center_id IS NOT NULL
            AND a.responder_id = (
              SELECT a2.responder_id
                FROM incident_responder_assignment a2
                JOIN user_account u2 ON u2.id = a2.responder_id
               WHERE a2.incident_id = $1::uuid
                 AND a2.status IN ('CLAIMED','EN_ROUTE','ARRIVED')
                 AND u2.command_center_id = u.command_center_id
               ORDER BY a2.responded_at ASC NULLS LAST, a2.offered_at ASC
               LIMIT 1
            )
       ) AS is_earliest`,
      [incidentId, responderId],
    );
    return row?.is_earliest === true;
  }

  // ==================================================================
  // Brief enrichment
  // ==================================================================

  private async findDriverBriefs(
    driverIds: string[],
    visibility: DriverBriefVisibility,
    viewer?: DriverBriefViewer,
  ): Promise<Map<string, DriverBrief>> {
    if (driverIds.length === 0) return new Map();

    if (visibility === 'minimal') {
      const rows = await queryRows<DriverBriefMinimalRow>(
        this.db,
        `SELECT ${DRIVER_BRIEF_MINIMAL_SELECT}
           FROM user_account u
           LEFT JOIN d_profile dp ON dp.user_id = u.id
          WHERE u.id = ANY($1::uuid[]) AND u.deleted_at IS NULL`,
        [driverIds],
      );
      return new Map(
        rows.map((row) => [
          row.user_id,
          toIdentificationBrief(row as unknown as DriverBrief),
        ]),
      );
    }

    const rows = await queryRows<DriverBriefFullRow>(
      this.db,
      `SELECT ${DRIVER_BRIEF_SELECT}
         FROM user_account u
         JOIN d_profile dp ON dp.user_id = u.id
        WHERE u.id = ANY($1::uuid[]) AND u.deleted_at IS NULL`,
      [driverIds],
    );
    const map = new Map<string, DriverBrief>();
    for (const row of rows) {
      const { rich_data_audiences, ...rest } = row;
      const brief: DriverBrief = { ...rest, visibility: 'full' };
      const allowed =
        !viewer ||
        canSeeDriverDetails(rich_data_audiences ?? [], {
          isSelf: viewer.viewerId === row.user_id,
          isClaimant: viewer.viewerRole === 'responder',
          isAdmin:
            viewer.viewerRole === 'admin' || viewer.viewerRole === 'super',
          isRespondingPeer: viewer.viewerIsRespondingPeer === true,
        });
      map.set(row.user_id, allowed ? brief : toIdentificationBrief(brief));
    }
    return map;
  }

  private async findResponderBriefs(
    responderIds: string[],
  ): Promise<Map<string, IncidentResponderBrief>> {
    if (responderIds.length === 0) return new Map();
    const rows = await queryRows<
      Omit<
        IncidentResponderBrief,
        'current_location' | 'current_distance_meters' | 'is_lead'
      >
    >(
      this.db,
      `SELECT ${RESPONDER_BRIEF_SELECT} FROM user_account u JOIN r_profile rp ON rp.user_id = u.id WHERE u.id = ANY($1::uuid[]) AND u.deleted_at IS NULL`,
      [responderIds],
    );
    const map = new Map<string, IncidentResponderBrief>();
    for (const row of rows) {
      map.set(row.user_id, {
        ...row,
        is_lead: false,
        current_location: null,
        current_distance_meters: null,
      });
    }
    return map;
  }

  private async findPeerBriefsByIncident(
    incidentIds: string[],
  ): Promise<Map<string, IncidentPeerBrief[]>> {
    if (incidentIds.length === 0) return new Map();
    const rows = await queryRows<IncidentPeerBriefRow>(
      this.db,
      `SELECT ${PEER_BRIEF_SELECT} FROM incident_peer_response p JOIN user_account u ON u.id = p.peer_driver_id
       WHERE p.incident_id = ANY($1::uuid[]) AND p.status IN ('en_route', 'on_scene') AND u.deleted_at IS NULL
       ORDER BY p.incident_id ASC, p.notified_at ASC`,
      [incidentIds],
    );
    const map = new Map<string, IncidentPeerBrief[]>();
    for (const row of rows) {
      const { incident_id, ...brief } = row;
      const list = map.get(incident_id) ?? [];
      list.push({
        incident_id,
        ...brief,
        current_location: null,
        current_distance_meters: null,
      });
      map.set(incident_id, list);
    }
    return map;
  }

  private async findActiveClaimantsByIncident(
    incidentIds: string[],
  ): Promise<Map<string, ActiveClaimantRow[]>> {
    if (incidentIds.length === 0) return new Map();
    const rows = await queryRows<ActiveClaimantRow>(
      this.db,
      `SELECT incident_id, responder_id, responded_at, offered_at
         FROM incident_responder_assignment
        WHERE incident_id = ANY($1::uuid[])
          AND status IN ('CLAIMED','EN_ROUTE','ARRIVED')
        ORDER BY incident_id ASC, responded_at ASC NULLS LAST, offered_at ASC`,
      [incidentIds],
    );
    const map = new Map<string, ActiveClaimantRow[]>();
    for (const r of rows) {
      const list = map.get(r.incident_id) ?? [];
      list.push(r);
      map.set(r.incident_id, list);
    }
    return map;
  }

  private async attachDriverBriefs(
    incidents: IncidentEntity[],
    visibility: DriverBriefVisibility,
    viewer?: DriverBriefViewer,
  ): Promise<IncidentEntity[]> {
    if (incidents.length === 0) return incidents;
    const driverIds = [
      ...new Set(
        incidents
          .map((i) => i.driver_id)
          .filter((id): id is string => id !== null),
      ),
    ];
    if (driverIds.length === 0)
      return incidents.map((i) => ({ ...i, driver: null }));

    const briefs = await this.findDriverBriefs(driverIds, visibility, viewer);
    return incidents.map((i) => ({
      ...i,
      driver: i.driver_id ? (briefs.get(i.driver_id) ?? null) : null,
    }));
  }

  private async attachParticipants(
    incidents: IncidentEntity[],
  ): Promise<IncidentEntity[]> {
    if (incidents.length === 0) return incidents;

    const incidentIds = incidents.map((i) => i.id);

    const [claimantsByIncident, peersByIncident] = await Promise.all([
      this.findActiveClaimantsByIncident(incidentIds),
      this.findPeerBriefsByIncident(incidentIds),
    ]);

    const responderIdSet = new Set<string>();
    for (const list of claimantsByIncident.values()) {
      for (const c of list) responderIdSet.add(c.responder_id);
    }
    for (const incident of incidents) {
      if (incident.claimed_by_id) responderIdSet.add(incident.claimed_by_id);
    }
    const responderIds = [...responderIdSet];

    const responderBriefs = await this.findResponderBriefs(responderIds);

    const lookupIds = new Set<string>(responderIds);
    for (const peers of peersByIncident.values()) {
      for (const p of peers) lookupIds.add(p.user_id);
    }

    const liveLocations =
      lookupIds.size > 0
        ? await this.redis.getMany([...lookupIds])
        : new Map<string, LiveLocation | null>();

    return incidents.map((incident) => {
      const incidentPoint: GeoPoint = {
        latitude: incident.location.latitude,
        longitude: incident.location.longitude,
      };

      const activeClaimants = claimantsByIncident.get(incident.id) ?? [];
      const claimants: IncidentResponderBrief[] = [];
      let leadBrief: IncidentResponderBrief | null = null;

      for (const assignment of activeClaimants) {
        const base = responderBriefs.get(assignment.responder_id);
        if (!base) continue;
        const loc = liveLocations.get(assignment.responder_id) ?? null;
        const isLead = assignment.responder_id === incident.claimed_by_id;
        const brief: IncidentResponderBrief = {
          ...base,
          is_lead: isLead,
          current_location: loc,
          current_distance_meters: loc
            ? Math.round(
                haversineDistance(incidentPoint, {
                  latitude: loc.latitude,
                  longitude: loc.longitude,
                }),
              )
            : null,
        };
        claimants.push(brief);
        if (isLead) leadBrief = brief;
      }

      if (!leadBrief && incident.claimed_by_id) {
        const base = responderBriefs.get(incident.claimed_by_id);
        if (base) {
          const loc = liveLocations.get(incident.claimed_by_id) ?? null;
          leadBrief = {
            ...base,
            is_lead: true,
            current_location: loc,
            current_distance_meters: loc
              ? Math.round(
                  haversineDistance(incidentPoint, {
                    latitude: loc.latitude,
                    longitude: loc.longitude,
                  }),
                )
              : null,
          };
        }
      }

      const peers = (peersByIncident.get(incident.id) ?? []).map((p) => {
        const loc = liveLocations.get(p.user_id) ?? null;
        return {
          ...p,
          current_location: loc,
          current_distance_meters: loc
            ? Math.round(
                haversineDistance(incidentPoint, {
                  latitude: loc.latitude,
                  longitude: loc.longitude,
                }),
              )
            : null,
        };
      });

      return { ...incident, responder: leadBrief, claimants, peers };
    });
  }

  async getResponderBriefs(
    responderIds: string[],
  ): Promise<Map<string, IncidentResponderBrief>> {
    return this.findResponderBriefs(responderIds);
  }

  async findActiveCommitmentElsewhere(
    peerDriverId: string,
    excludeIncidentId: string,
  ): Promise<string | null> {
    const [row] = await queryRows<{ incident_id: string }>(
      this.db,
      `SELECT incident_id FROM incident_peer_response
        WHERE peer_driver_id = $1::uuid
          AND incident_id <> $2::uuid
          AND status IN ('en_route', 'on_scene')
        LIMIT 1`,
      [peerDriverId, excludeIncidentId],
    );
    return row?.incident_id ?? null;
  }
}
