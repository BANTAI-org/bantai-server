import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { DatabaseService } from '../../database/database.service';
import { RedisService } from '../redis/redis.service';
import { IncidentRepository } from './incidents.repository';
import {
  type IncidentCreatedEvent,
  IncidentEvents,
} from './events/incident-events';
import { ThreatCategory } from './enums/threat-category.enum';
import { ThreatLevel } from './enums/threat-level.enum';
import { IncidentSeverity } from './enums/incident-severity.enum';
import { isPeerHelpEligible } from './utils/peer-help-policy.util';

const SEARCH_RADIUS_METERS = 3000;
const SEARCH_LIMIT = 50;

@Injectable()
export class PeerDispatchService {
  private readonly logger = new Logger(PeerDispatchService.name);

  constructor(
    private readonly redis: RedisService,
    private readonly db: DatabaseService,
    private readonly repo: IncidentRepository,
    private readonly events: EventEmitter2,
  ) {}

  /**
   * Triggered by `IncidentService.createIncident` via the event bus.
   *
   * NOTE: the `@OnEvent(IncidentEvents.CREATED)` decorator below is
   * load-bearing. `IncidentService.createIncident` only calls
   * `events.emit(IncidentEvents.CREATED, event)` — it does NOT inject
   * PeerDispatchService. Without this subscription, no
   * `incident_peer_response` rows are ever written and no
   * `peer.notified` event fires. Remove it and every peer-related
   * integration test breaks (5 failures: NOTIFIED peer visibility,
   * peer stand-down on resolve/cancel, victim exclusion, etc.).
   */
  @OnEvent(IncidentEvents.CREATED)
  async dispatchPeers(event: IncidentCreatedEvent): Promise<void> {
    try {
      // 1. Eligibility gate. An incident must be a plain ASSIST, not a
      //    weapon, and the responder must be able to assess it as MINOR
      //    before peers are offered help.
      const eligible = isPeerHelpEligible({
        threat_category: event.threatCategory,
        threat_type: event.threatType,
        severity: event.severity ?? IncidentSeverity.UNKNOWN,
        threat_level:
          event.threatCategory === ThreatCategory.ASSIST
            ? ThreatLevel.CLEAR
            : ThreatLevel.ACTIVE_THREAT,
      });
      if (!eligible) return;

      // 2. Spatial search — 3 km, capped at 50 candidates.
      const nearby = await this.redis.findNearby(
        'driver',
        event.location,
        SEARCH_RADIUS_METERS,
        { limit: SEARCH_LIMIT },
      );
      if (nearby.length === 0) return;

      // 3. Exclude the victim.
      //
      // The victim's driver_id IS the incident's driver_id. They are at
      // `location` because they RAISED the incident, not because they
      // are a nearby rider who can help. Without this filter:
      //   - a row (incident_id, peer_driver_id = victim, 'notified') is
      //     written into incident_peer_response;
      //   - the victim gets an incident.peer_nearby socket event about
      //     their own incident;
      //   - the victim shows up in the incident's `peers` array;
      //   - recordPeerResponse will let them commit as en_route / on_scene
      //     to their own incident, after which the single-commitment gate
      //     in findActiveCommitmentElsewhere will block them from helping
      //     anywhere else.
      //
      // When driverId is null (CENTER_MANUAL walk-in), nothing is
      // filtered and every nearby on-duty driver is a legitimate peer.
      const candidates = nearby.filter((d) => d.user_id !== event.driverId);
      if (candidates.length === 0) return;

      // 4. On-duty filter.
      const onDutyIds = await this.repo.filterOnDutyDrivers(
        candidates.map((d) => d.user_id),
      );
      if (onDutyIds.length === 0) return;

      const onDutyNearby = candidates.filter((d) =>
        onDutyIds.includes(d.user_id),
      );

      // 5. Persist peer response rows (one per on-duty peer, no wave_id —
      //    peer dispatch is not part of the responder wave engine).
      const peerIds = onDutyNearby.map((d) => d.user_id);
      const distances = onDutyNearby.map((d) => d.distance_meters);
      await this.db.query(
        `INSERT INTO incident_peer_response
           (incident_id, peer_driver_id, distance_meters, status)
         SELECT $1::uuid, unnest($2::uuid[]), unnest($3::numeric[]), 'notified'
         ON CONFLICT (incident_id, peer_driver_id) DO NOTHING`,
        [event.incidentId, peerIds, distances],
      );

      // 6. Notify the socket gateway — it will fan out incident.peer_nearby
      //    to each peer's user room and join them to the incident room.
      this.events.emit('peer.notified', {
        incidentId: event.incidentId,
        nearbyDrivers: onDutyNearby,
        incident: event,
      });
    } catch (error) {
      this.logger.error(
        `Peer dispatch failed for incident ${event.incidentId}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }
}
