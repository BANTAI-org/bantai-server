import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import type { Redis } from 'ioredis';
import { DatabaseService } from '../../database/database.service';
import { queryRows } from '../../common/utils/cursor-pagination-helper.util';
import { haversineDistance } from '../../common/utils/geo.utils';
import { RedisService } from '../redis/redis.service';
import { REDIS_CLIENT } from '../redis/provider/redis.provider';
import { IncidentStatus } from './enums/incident-status.enum';
import type { IncidentTrackingDto } from './interfaces/incident-track.interface';
import { IncidentEvents } from './events/incident-events';
import type {
  IncidentTrackingUpdatedEvent,
  IncidentStatusChangedEvent,
} from './events/incident-events';

/**
 * Mixed city traffic (≈30 km/h). Upgrade path: derive from the
 * responder's rolling average (v2) or OSRM (v3).
 */
const AVG_SPEED_MPS = 8.33;

/** A fix older than this is not used for a "live" ETA. */
const STALE_FIX_MS = 90_000;

const GPS_CHANNEL_PREFIX = 'gps:updates:';
const GPS_CHANNEL_PATTERN = `${GPS_CHANNEL_PREFIX}*`;

/**
 * Redis hash maintained by `onStatusChanged` (responderId -> incidentId).
 * Kept for backward compat; the new GPS handler no longer gates on it —
 * the assignment table is the source of truth under multi-claim (023).
 */
const TRACKING_CLAIMANT_KEY = 'tracking:claimant';

interface Point {
  lat: number;
  lng: number;
}

@Injectable()
export class TrackingService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TrackingService.name);
  private subscriber!: Redis;

  constructor(
    private readonly db: DatabaseService,
    private readonly redis: RedisService,
    @Inject(REDIS_CLIENT) private readonly redisRaw: Redis,
    private readonly events: EventEmitter2,
  ) {}

  // =====================================================================
  // PUBLIC: snapshot (lead responder)
  // =====================================================================

  /**
   * Tracking snapshot for the incident's lead responder.
   *
   * Returns null only when the incident row is missing. Other missing
   * data gives a DTO with null fields.
   *
   * Handles `assignment_status` from the LEFT JOIN on the lead's
   * assignment row:
   *   - `undefined` (column not queried, e.g. legacy mocks) → fall back to
   *     incident status
   *   - `null`      (LEFT JOIN found no assignment row) → don't track
   *   - `'ARRIVED'` → 0 / 0 (on scene)
   *   - `'CLAIMED'` or `'EN_ROUTE'` → travelling, fetch GPS
   *   - anything else (`'STOOD_DOWN'`, `'OFFERED'`) → don't track
   */
  async computeTracking(
    incidentId: string,
  ): Promise<IncidentTrackingDto | null> {
    const [row] = await queryRows<
      Point & {
        id: string;
        claimed_by_id: string | null;
        status: IncidentStatus;
        assignment_status: string | null | undefined;
        f_name: string | null;
        l_name: string | null;
      }
    >(
      this.db,
      `SELECT i.id,
              ST_X(i.location::geometry) AS lng,
              ST_Y(i.location::geometry) AS lat,
              i.claimed_by_id,
              i.status,
              a.status::text AS assignment_status,
              u.f_name,
              u.l_name
         FROM incident i
         LEFT JOIN user_account u ON u.id = i.claimed_by_id
         LEFT JOIN incident_responder_assignment a
           ON a.incident_id = i.id AND a.responder_id = i.claimed_by_id
        WHERE i.id = $1::uuid`,
      [incidentId],
    );
    if (!row) return null;

    const base: IncidentTrackingDto = {
      incident_id: row.id,
      status: row.status,
      responder_id: row.claimed_by_id,
      responder_name: this.fullName(row.f_name, row.l_name),
      distance_meters: null,
      eta_seconds: null,
      last_seen_at: null,
      is_live: false,
      computed_at: new Date().toISOString(),
    };

    if (!row.claimed_by_id) return base;

    const isClosed =
      row.status === IncidentStatus.RESOLVED ||
      row.status === IncidentStatus.CANCELLED;

    // `undefined` = column not queried (older test mocks); `null` = LEFT
    // JOIN found no matching assignment row. These mean different things:
    // `null` is a real answer ("no assignment") → don't track; `undefined`
    // means the query didn't return the column → fall back to incident
    // status.
    const assignmentKnown = row.assignment_status !== undefined;

    const leadHasArrived = assignmentKnown
      ? row.assignment_status === 'ARRIVED'
      : row.status === IncidentStatus.ON_SCENE;

    if (isClosed || leadHasArrived) {
      return { ...base, distance_meters: 0, eta_seconds: 0 };
    }

    // Only CLAIMED or EN_ROUTE means the lead is still travelling. Under
    // multi-claim (023) the incident can be ON_SCENE (a teammate arrived)
    // while the lead is EN_ROUTE — the assignment status, not the
    // incident status, decides. If the assignment column wasn't queried
    // (legacy mock), fall back to "assume travelling".
    const leadIsTravelling = assignmentKnown
      ? row.assignment_status === 'CLAIMED' ||
        row.assignment_status === 'EN_ROUTE'
      : true;

    if (!leadIsTravelling) return base;

    const fix = await this.redis.getFresh(row.claimed_by_id, STALE_FIX_MS);
    if (!fix) return base;

    const distance = this.distanceMeters(row, fix);

    return {
      ...base,
      distance_meters: distance,
      eta_seconds: this.etaSeconds(distance),
      last_seen_at: new Date(fix.updated_at).toISOString(),
      is_live: true,
    };
  }

  // =====================================================================
  // PUBLIC: arrival geofence
  // =====================================================================

  async computeDistanceForResponder(
    incidentId: string,
    responderId: string,
  ): Promise<{ distance_meters: number | null } | null> {
    const [row] = await queryRows<Point>(
      this.db,
      `SELECT ST_X(location::geometry) AS lng,
              ST_Y(location::geometry) AS lat
         FROM incident
        WHERE id = $1::uuid`,
      [incidentId],
    );
    if (!row) return null;

    const fix = await this.redis.getFresh(responderId, STALE_FIX_MS);
    if (!fix) return { distance_meters: null };

    return { distance_meters: this.distanceMeters(row, fix) };
  }

  // =====================================================================
  // STATUS_CHANGED: maintain tracking:claimant map (backward compat)
  // =====================================================================

  /**
   * Maintains the `tracking:claimant` hash (responderId -> incidentId).
   * Kept for backward compatibility; the new GPS handler no longer reads
   * this hash — it queries the assignment table directly. Safe to keep
   * (writes are cheap and might be consumed by other services).
   */
  @OnEvent(IncidentEvents.STATUS_CHANGED)
  async onStatusChanged(event: IncidentStatusChangedEvent): Promise<void> {
    const responderId = event.claimedById;
    if (!responderId) return;

    try {
      if (
        event.status === IncidentStatus.CLAIMED ||
        event.status === IncidentStatus.EN_ROUTE
      ) {
        await this.redisRaw.hset(
          TRACKING_CLAIMANT_KEY,
          responderId,
          event.incidentId,
        );
      } else {
        await this.redisRaw.hdel(TRACKING_CLAIMANT_KEY, responderId);
      }
    } catch (error) {
      this.logger.error(
        `Failed to update tracking map for incident ${event.incidentId}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  // =====================================================================
  // LIFECYCLE
  // =====================================================================

  async onModuleInit(): Promise<void> {
    // A subscribed connection can't run normal commands, so use a duplicate.
    this.subscriber = this.redisRaw.duplicate();

    this.subscriber.on('error', (err) => {
      this.logger.error('Tracking subscriber error', err?.stack ?? String(err));
    });

    this.subscriber.on('pmessage', (_pattern, channel) => {
      void this.handleGpsUpdate(channel);
    });

    await this.subscriber.psubscribe(GPS_CHANNEL_PATTERN);

    this.logger.log(
      `Tracking subscriber started (pattern: ${GPS_CHANNEL_PATTERN})`,
    );
  }

  async onModuleDestroy(): Promise<void> {
    if (!this.subscriber) return;
    try {
      await this.subscriber.punsubscribe(GPS_CHANNEL_PATTERN);
    } catch {
      /* ignore */
    }
    await this.subscriber.quit().catch(() => undefined);
  }

  // =====================================================================
  // GPS PING HANDLER (multi-claimant aware)
  // =====================================================================

  /**
   * Emits one tracking update per active incident the responder is
   * currently travelling to. Under multi-claim (023), any responder with
   * a CLAIMED or EN_ROUTE assignment gets tracked — lead or not. The
   * assignment table is the sole source of truth; no Redis gate is
   * consulted (the older `tracking:claimant` hash isn't read here).
   */
  private async handleGpsUpdate(channel: string): Promise<void> {
    const responderId = channel.slice(GPS_CHANNEL_PREFIX.length);
    if (!responderId) return;

    try {
      const rows = await queryRows<
        Point & {
          incident_id: string;
          f_name: string | null;
          l_name: string | null;
        }
      >(
        this.db,
        `SELECT i.id AS incident_id,
                ST_X(i.location::geometry) AS lng,
                ST_Y(i.location::geometry) AS lat,
                u.f_name,
                u.l_name
           FROM incident_responder_assignment a
           JOIN incident i ON i.id = a.incident_id
           JOIN user_account u ON u.id = a.responder_id
          WHERE a.responder_id = $1::uuid
            AND a.status IN ('CLAIMED', 'EN_ROUTE')
            AND i.status NOT IN ('RESOLVED', 'CANCELLED')`,
        [responderId],
      );
      if (rows.length === 0) return;

      const fix = await this.redis.getFresh(responderId, STALE_FIX_MS);
      if (!fix) return;

      for (const row of rows) {
        const distance = this.distanceMeters(row, fix);
        const payload: IncidentTrackingUpdatedEvent = {
          incidentId: row.incident_id,
          responderId,
          responderName: this.fullName(row.f_name, row.l_name),
          distanceMeters: distance,
          etaSeconds: this.etaSeconds(distance),
          lastSeenAt: new Date(fix.updated_at).toISOString(),
          computedAt: new Date().toISOString(),
        };
        this.events.emit(IncidentEvents.TRACKING_UPDATED, payload);
      }
    } catch (error) {
      this.logger.error(
        `GPS tracking failed for responder ${responderId}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  // =====================================================================
  // HELPERS
  // =====================================================================

  private distanceMeters(
    incident: Point,
    fix: { latitude: number; longitude: number },
  ): number {
    return Math.round(
      haversineDistance(
        { latitude: incident.lat, longitude: incident.lng },
        { latitude: fix.latitude, longitude: fix.longitude },
      ),
    );
  }

  private etaSeconds(distance: number): number {
    return Math.max(0, Math.round(distance / AVG_SPEED_MPS));
  }

  private fullName(first: string | null, last: string | null): string | null {
    return first && last ? `${first} ${last}` : null;
  }
}
