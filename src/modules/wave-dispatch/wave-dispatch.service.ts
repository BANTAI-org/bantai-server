import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { OnEvent, EventEmitter2 } from '@nestjs/event-emitter';
import { IncidentRepository } from '../incidents/incidents.repository';
import { RedisService, NearbyUser } from '../redis/redis.service';
import { IncidentEvents } from '../incidents/events/incident-events';
import type { IncidentCreatedEvent } from '../incidents/events/incident-events';
import type { IncidentEntity } from '../incidents/interfaces/incident-entity.interface';
import type { IncidentResponderBrief } from '../incidents/interfaces/incident-participants.interface';

/**
 * Payload shape for the `wave.issued` event.
 *
 * Deliberately narrower than `NearbyUser`: the gateway only needs the
 * responder's id and distance from the incident to route the offer
 * message. Shipping the responder's own live `location` back to them is
 * redundant (they already know where they are) and wastes wire bytes on
 * every wave.
 *
 * Kept as a top-level type (not inline) so the gateway can import it and
 * keep its listener signature in lockstep with what the service actually
 * emits.
 */
export interface WaveIssuedResponder {
  user_id: string;
  distance_meters: number;
}

export interface WaveIssuedPayload {
  incidentId: string;
  waveId: string;
  waveNumber: number;
  responders: WaveIssuedResponder[];
}

const WAVE_TIMERS_MS = {
  WAVE_2: 20_000,
  WAVE_3: 40_000,
  SLA: 60_000,
} as const;

const WAVE_RADIUS_METERS = {
  WAVE_1: 1_000,
  WAVE_2: 4_000,
  WAVE_3: 10_000,
} as const;

const STOP_STATUSES = new Set([
  'CLAIMED',
  'RESOLVED',
  'CANCELLED',
  'ESCALATED',
]);

@Injectable()
export class WaveDispatchService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WaveDispatchService.name);

  /**
   * Per-incident timer handles so a status change (e.g. CLAIMED) can
   * cancel every pending wave without scanning the whole schedule. Keyed
   * by incidentId; the array holds every setTimeout returned by
   * armTimers() or recoverIncident().
   */
  private readonly activeTimers = new Map<string, NodeJS.Timeout[]>();

  constructor(
    private readonly incidentRepository: IncidentRepository,
    private readonly redisService: RedisService,
    private readonly events: EventEmitter2,
  ) {}

  // =====================================================================
  // LIFECYCLE
  // =====================================================================

  async onModuleInit(): Promise<void> {
    try {
      const orphans = await this.incidentRepository.findDispatchingIncidents();
      if (orphans.length === 0) {
        this.logger.log('Wave engine: no orphaned incidents to recover');
        return;
      }

      this.logger.warn(
        `Wave engine: recovering ${orphans.length} orphaned DISPATCHING incidents`,
      );
      for (const incident of orphans) {
        this.recoverIncident(incident);
      }
    } catch (error) {
      this.logger.error(
        'Wave engine: recovery failed',
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  onModuleDestroy(): void {
    for (const timers of this.activeTimers.values()) {
      timers.forEach((timer) => clearTimeout(timer));
    }
    this.activeTimers.clear();
  }

  // =====================================================================
  // EVENT HANDLERS
  // =====================================================================

  @OnEvent(IncidentEvents.CREATED)
  async handleIncidentCreated(event: IncidentCreatedEvent): Promise<void> {
    this.logger.log(
      `Starting wave sequence for incident ${event.incidentId} ` +
        `(trigger=${event.triggerSource}, threat=${event.threatCategory}/${event.threatType})`,
    );

    await this.issueWave(event, 1, WAVE_RADIUS_METERS.WAVE_1);
    this.armTimers(event);
  }

  @OnEvent(IncidentEvents.STATUS_CHANGED)
  async handleStatusChanged(event: {
    incidentId: string;
    status: string;
  }): Promise<void> {
    // Terminal-for-dispatch statuses cancel every pending wave.
    if (STOP_STATUSES.has(event.status)) {
      const timers = this.activeTimers.get(event.incidentId);
      if (timers) {
        timers.forEach((timer) => clearTimeout(timer));
        this.activeTimers.delete(event.incidentId);
        this.logger.log(
          `Cleared pending waves for incident ${event.incidentId} (Status: ${event.status})`,
        );
      }
      return;
    }

    // Back into the pool (stand-down path): re-arm if nothing is pending.
    if (event.status === 'DISPATCHING') {
      if (this.activeTimers.has(event.incidentId)) return;

      try {
        const incident = await this.incidentRepository.findIncidentById(
          event.incidentId,
        );
        if (!incident) return;

        this.logger.log(
          `Re-arming waves for incident ${event.incidentId} (back to DISPATCHING)`,
        );
        this.recoverIncident(incident);
      } catch (error) {
        this.logger.error(
          `Failed to re-arm waves for ${event.incidentId}`,
          error instanceof Error ? error.stack : String(error),
        );
      }
    }
  }

  // =====================================================================
  // INTERNAL — TIMER SCHEDULING
  // =====================================================================

  /**
   * Schedules Waves 2, 3, and the SLA escalation at their fixed offsets
   * from "now". Called once, right after Wave 1 fires.
   */
  private armTimers(event: IncidentCreatedEvent): void {
    const timers: NodeJS.Timeout[] = [
      setTimeout(() => {
        void this.checkAndFireNextWave(event, 2, WAVE_RADIUS_METERS.WAVE_2);
      }, WAVE_TIMERS_MS.WAVE_2),

      setTimeout(() => {
        void this.checkAndFireNextWave(event, 3, WAVE_RADIUS_METERS.WAVE_3);
      }, WAVE_TIMERS_MS.WAVE_3),

      setTimeout(() => {
        void this.triggerSlaEscalation(event);
      }, WAVE_TIMERS_MS.SLA),
    ];

    this.activeTimers.set(event.incidentId, timers);
  }

  /**
   * Rebuilds the schedule for an incident that was already in DISPATCHING
   * when the server booted (or when it flipped back to DISPATCHING).
   *
   * Uses the incident's age to decide which waves are still in the future
   * — Waves whose deadline has already passed fire immediately (catch-up),
   * Waves still ahead get a normal timer, and the SLA escalates right
   * away if the 60s deadline is already past.
   *
   * Idempotent: any pre-existing timers for this incident are cleared
   * first, so calling it twice doesn't double-fire anything.
   */
  private recoverIncident(incident: IncidentEntity): void {
    // Clear any stale timers from a prior armTimers/recoverIncident call.
    const existing = this.activeTimers.get(incident.id);
    if (existing) {
      existing.forEach((timer) => clearTimeout(timer));
      this.activeTimers.delete(incident.id);
    }

    const ageMs = Date.now() - new Date(incident.created_at).getTime();
    const event = this.toCreatedEvent(incident);
    const timers: NodeJS.Timeout[] = [];

    // Wave 2 — 20s
    if (ageMs < WAVE_TIMERS_MS.WAVE_2) {
      timers.push(
        setTimeout(
          () =>
            void this.checkAndFireNextWave(event, 2, WAVE_RADIUS_METERS.WAVE_2),
          WAVE_TIMERS_MS.WAVE_2 - ageMs,
        ),
      );
    } else if (ageMs < WAVE_TIMERS_MS.WAVE_3) {
      // Past the Wave 2 deadline but before Wave 3 — fire Wave 2 as a
      // catch-up so responders in the wider radius still get a chance.
      void this.checkAndFireNextWave(event, 2, WAVE_RADIUS_METERS.WAVE_2);
    }

    // Wave 3 — 40s
    if (ageMs < WAVE_TIMERS_MS.WAVE_3) {
      timers.push(
        setTimeout(
          () =>
            void this.checkAndFireNextWave(event, 3, WAVE_RADIUS_METERS.WAVE_3),
          WAVE_TIMERS_MS.WAVE_3 - ageMs,
        ),
      );
    }

    // SLA — 60s
    if (ageMs < WAVE_TIMERS_MS.SLA) {
      timers.push(
        setTimeout(
          () => void this.triggerSlaEscalation(event),
          WAVE_TIMERS_MS.SLA - ageMs,
        ),
      );
    } else {
      void this.triggerSlaEscalation(event);
    }

    if (timers.length > 0) {
      this.activeTimers.set(incident.id, timers);
    }

    this.logger.log(
      `Recovered incident ${incident.id} (age ${Math.round(ageMs / 1000)}s)`,
    );
  }

  // =====================================================================
  // INTERNAL — WAVE EXECUTION
  // =====================================================================

  /**
   * Fires the next wave only if the incident is still unclaimed. Claimed
   * incidents short-circuit — we don't want to spam responders after
   * someone has already won the race.
   */
  private async checkAndFireNextWave(
    event: IncidentCreatedEvent,
    waveNumber: number,
    radiusMeters: number,
  ): Promise<void> {
    try {
      const isUnclaimed = await this.incidentRepository.isIncidentUnclaimed(
        event.incidentId,
      );

      if (isUnclaimed) {
        await this.issueWave(event, waveNumber, radiusMeters);
      } else {
        this.logger.log(
          `Incident ${event.incidentId} was claimed or closed. Skipping Wave #${waveNumber}.`,
        );
      }
    } catch (error) {
      this.logger.error(
        `Failed to check wave status for ${event.incidentId}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  /**
   * Escalates to the first available command center if the incident is
   * still unclaimed at the SLA deadline. Emits `incident.sla_timeout` so
   * the IncidentService's own handler drives the actual escalation —
   * this service doesn't own CC routing.
   */
  private async triggerSlaEscalation(
    event: IncidentCreatedEvent,
  ): Promise<void> {
    try {
      const isUnclaimed = await this.incidentRepository.isIncidentUnclaimed(
        event.incidentId,
      );

      if (!isUnclaimed) return;

      this.logger.warn(
        `Incident ${event.incidentId} hit SLA timeout. Escalating to Command Center.`,
      );
      this.events.emit('incident.sla_timeout', {
        incidentId: event.incidentId,
      });
    } catch (error) {
      this.logger.error(
        `Failed SLA check for ${event.incidentId}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  /**
   * Spatial search → filter to on-duty → persist assignments → emit
   * offers. Deduplicated at the DB layer (createWaveAssignments returns
   * only NEWLY inserted responder IDs), so a responder already offered
   * in Wave 1 doesn't get a second ping in Wave 2.
   *
   * Payload discipline:
   *   - `wave.issued` uses the narrow `WaveIssuedResponder` shape, NOT
   *     `NearbyUser`. The gateway doesn't need the responder's own
   *     location and shipping it wastes bytes.
   *   - `notification.created` carries only the flattened fields the
   *     inbox needs (userId, title, body, relatedEntityId).
   *
   * Logging discipline:
   *   - Every offer log names the actual person (First Last [agency/callsign] @ Nm)
   *     so a support engineer can answer "why was Alice paged?" without
   *     joining a DB by hand. Enrichment is a single batched query on
   *     `verifiedResponders` only — never on the entire nearby set.
   *   - If briefs can't be loaded (DB blip), falls back to `user_id` and
   *     the wave proceeds unchanged.
   */
  private async issueWave(
    event: IncidentCreatedEvent,
    waveNumber: number,
    radiusMeters: number,
  ): Promise<void> {
    try {
      this.logger.log(
        `Wave #${waveNumber} (${radiusMeters}m) for incident ${event.incidentId}: starting`,
      );

      const nearbyResponders = await this.redisService.findNearby(
        'responder',
        event.location,
        radiusMeters,
        { maxAgeMs: 30_000 },
      );

      if (nearbyResponders.length === 0) {
        this.logger.debug(
          `Wave #${waveNumber} for incident ${event.incidentId}: ` +
            `no responders within ${radiusMeters}m`,
        );
        return;
      }

      // Only dispatch to responders who are actually on duty with a
      // non-deleted, non-deactivated account.
      const activeIds = await this.incidentRepository.filterOnDutyResponders(
        nearbyResponders.map((r) => r.user_id),
      );

      const verifiedResponders: NearbyUser[] = nearbyResponders.filter((r) =>
        activeIds.includes(r.user_id),
      );

      if (verifiedResponders.length === 0) {
        this.logger.debug(
          `Wave #${waveNumber} for incident ${event.incidentId}: ` +
            `${nearbyResponders.length} nearby responder(s), all off-duty/inactive`,
        );
        return;
      }

      // 🚨 Enriched logging — one batched query for names/agency/rank.
      // Wrapped in try/catch separately so a brief-lookup failure never
      // aborts a wave. Falls back to user_id in the log.
      const responderBriefs = await this.loadResponderBriefs(
        verifiedResponders.map((r) => r.user_id),
      );

      const waveId = await this.incidentRepository.createDispatchWave(
        event.incidentId,
        radiusMeters,
      );

      // The repo returns only the NEWLY inserted responder IDs; anyone
      // already offered in a prior wave is silently skipped.
      const insertedResponderIds =
        await this.incidentRepository.createWaveAssignments(
          event.incidentId,
          waveId,
          verifiedResponders.map((r) => ({
            user_id: r.user_id,
            distance_meters: r.distance_meters,
          })),
        );

      const newlyOfferedResponders: NearbyUser[] = verifiedResponders.filter(
        (r) => insertedResponderIds.includes(r.user_id),
      );
      const alreadyOfferedResponders: NearbyUser[] = verifiedResponders.filter(
        (r) => !insertedResponderIds.includes(r.user_id),
      );

      if (alreadyOfferedResponders.length > 0) {
        this.logger.debug(
          `Wave #${waveNumber} for incident ${event.incidentId}: ` +
            `skipped ${alreadyOfferedResponders.length} already-offered — ` +
            this.describeResponders(alreadyOfferedResponders, responderBriefs),
        );
      }

      if (newlyOfferedResponders.length === 0) {
        this.logger.log(
          `Wave #${waveNumber} for incident ${event.incidentId}: ` +
            `no new responders to offer (all ${verifiedResponders.length} on-duty already offered)`,
        );
        return;
      }

      // Log the human-readable list of who is being paged.
      this.logger.log(
        `Wave #${waveNumber} for incident ${event.incidentId}: ` +
          `offered to ${newlyOfferedResponders.length} new responder(s) — ` +
          this.describeResponders(newlyOfferedResponders, responderBriefs),
      );

      // NARROW the payload to the gateway's declared contract. NearbyUser
      // carries a `location` object the gateway never reads; sending it
      // would add ~60 bytes per responder to every wave for no reason.
      const respondersPayload: WaveIssuedResponder[] =
        newlyOfferedResponders.map((r) => ({
          user_id: r.user_id,
          distance_meters: r.distance_meters,
        }));

      const wavePayload: WaveIssuedPayload = {
        incidentId: event.incidentId,
        waveId,
        waveNumber,
        responders: respondersPayload,
      };

      this.events.emit('wave.issued', wavePayload);

      // Fan out one inbox notification per newly-offered responder.
      for (const responder of newlyOfferedResponders) {
        this.events.emit('notification.created', {
          userId: responder.user_id,
          title: 'New Emergency Assignment',
          body: `Incident ${Math.round(responder.distance_meters)}m away — Wave #${waveNumber}`,
          type: 'dispatch_assigned',
          relatedEntityId: event.incidentId,
        });
      }
    } catch (error) {
      this.logger.error(
        `Failed to issue Wave #${waveNumber}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  // =====================================================================
  // INTERNAL — LOG ENRICHMENT HELPERS
  // =====================================================================

  /**
   * Loads responder identity briefs for logging. Swallows any failure
   * (DB down, unknown IDs) and returns an empty map — a broken brief
   * lookup must never abort a wave. The describeResponders() helper
   * falls back to bare user_ids when the map is empty.
   */
  private async loadResponderBriefs(
    responderIds: string[],
  ): Promise<Map<string, IncidentResponderBrief>> {
    if (responderIds.length === 0) return new Map();
    try {
      return await this.incidentRepository.getResponderBriefs(responderIds);
    } catch (error) {
      this.logger.warn(
        `Could not load responder briefs for logging (${responderIds.length} id(s)); ` +
          `falling back to bare ids. ${
            error instanceof Error ? error.message : String(error)
          }`,
      );
      return new Map();
    }
  }

  /**
   * Formats responders for a log line as
   * `Sgt Alice Responder [police/PCPT-1] @ 850m; Bob Responder [barangay_tanod] @ 920m`.
   *
   * Falls back to `<user_id> @ Nm` when the brief is missing so a
   * transient DB issue doesn't produce a log line with `undefined`.
   */
  private describeResponders(
    responders: NearbyUser[],
    briefs: Map<string, IncidentResponderBrief>,
  ): string {
    return responders
      .map((r) => {
        const distance = Math.round(r.distance_meters);
        const brief = briefs.get(r.user_id);
        if (!brief) {
          return `${r.user_id} @ ${distance}m`;
        }
        const rank =
          brief.rank && brief.rank !== 'none' ? `${brief.rank} ` : '';
        const name = `${brief.f_name} ${brief.l_name}`.trim();
        const callSign = brief.call_sign ? `/${brief.call_sign}` : '';
        return `${rank}${name} [${brief.agency}${callSign}] @ ${distance}m`;
      })
      .join('; ');
  }

  // =====================================================================
  // INTERNAL — MAPPING
  // =====================================================================

  /**
   * Reconstructs the rich `IncidentCreatedEvent` from an `IncidentEntity`
   * so recovered incidents can flow through the same wave machinery as
   * freshly-created ones.
   */
  private toCreatedEvent(incident: IncidentEntity): IncidentCreatedEvent {
    return {
      incidentId: incident.id,
      driverId: incident.driver_id,
      claimedById: incident.claimed_by_id,
      // FIX: IncidentBasePayload requires `claimants` (multi-claim, 023).
      // IncidentEntity carries it (empty array when no active claimants),
      // but toCreatedEvent was written before that field was added.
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
    };
  }
}
