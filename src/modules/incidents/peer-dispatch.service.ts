import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { RedisService, NearbyUser } from '../redis/redis.service';
import { DatabaseService } from '../../database/database.service';
import { IncidentRepository } from './incidents.repository';
import {
  type IncidentCreatedEvent,
  IncidentEvents,
} from './events/incident-events';
import { isPeerHelpEligible } from './utils/peer-help-policy.util';
import { IncidentSeverity } from './enums/incident-severity.enum';
import { ThreatCategory } from './enums/threat-category.enum';
import { ThreatLevel } from './enums/threat-level.enum';

@Injectable()
export class PeerDispatchService {
  private readonly logger = new Logger(PeerDispatchService.name);

  constructor(
    private readonly redis: RedisService,
    private readonly db: DatabaseService,
    private readonly incidentRepository: IncidentRepository,
    private readonly events: EventEmitter2,
  ) {}

  @OnEvent(IncidentEvents.CREATED)
  async dispatchPeers(event: IncidentCreatedEvent): Promise<void> {
    try {
      const isEligible = isPeerHelpEligible({
        threat_type: event.threatType,
        threat_category: event.threatCategory,
        severity: event.severity ?? IncidentSeverity.UNKNOWN,
        threat_level:
          event.threatCategory === ThreatCategory.ASSIST
            ? ThreatLevel.CLEAR
            : ThreatLevel.ACTIVE_THREAT,
      });

      if (!isEligible) {
        this.logger.debug(
          `Incident ${event.incidentId} is not peer-eligible. Skipping peer dispatch.`,
        );
        return;
      }

      const nearbyDrivers = await this.redis.findNearby(
        'driver',
        event.location,
        3000,
        { limit: 50 },
      );

      if (nearbyDrivers.length === 0) {
        this.logger.debug(
          `No nearby drivers found for incident ${event.incidentId}`,
        );
        return;
      }

      const activeIds = await this.incidentRepository.filterOnDutyDrivers(
        nearbyDrivers.map((d) => d.user_id),
      );

      const verifiedDrivers = nearbyDrivers.filter((d) =>
        activeIds.includes(d.user_id),
      );

      if (verifiedDrivers.length === 0) {
        this.logger.debug(
          `All nearby drivers for incident ${event.incidentId} are off-duty or inactive.`,
        );
        return;
      }

      await this.savePeerResponses(event.incidentId, verifiedDrivers);

      // 🚨 FIXED: Pass `incident: event` down to the gateway
      this.events.emit('peer.notified', {
        incidentId: event.incidentId,
        nearbyDrivers: verifiedDrivers,
        incident: event,
      });

      this.logger.log(
        `Peer dispatch: notified ${verifiedDrivers.length} verified drivers for incident ${event.incidentId}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed peer dispatch for incident ${event.incidentId}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  private async savePeerResponses(
    incidentId: string,
    nearbyDrivers: NearbyUser[],
  ): Promise<void> {
    if (nearbyDrivers.length === 0) return;

    const driverIds = nearbyDrivers.map((d) => d.user_id);
    const distances = nearbyDrivers.map((d) => d.distance_meters);

    await this.db.query(
      `INSERT INTO incident_peer_response (
         incident_id,
         peer_driver_id,
         status,
         distance_meters
       )
       SELECT $1::uuid,
              unnest($2::uuid[]),
              'notified'::peer_response_status,
              unnest($3::numeric[])
       ON CONFLICT (incident_id, peer_driver_id) DO NOTHING`,
      [incidentId, driverIds, distances],
    );
  }
}
