import type { LiveLocation } from '../../redis/redis.service';
import type { PeerResponseStatus } from '../enums/peer-response-status.enum';

/**
 * Brief for a responder currently claimed to an incident.
 * Returned on enriched incidents so clients (map UI) can render
 * the responder pin with live distance.
 *
 * Under multi-claim (cap 3), the entity carries an array of these in
 * `claimants[]`. The singular `responder` field continues to be the
 * lead claimant (`is_lead: true`).
 */
export interface IncidentResponderBrief {
  user_id: string;
  f_name: string;
  l_name: string;
  avatar_url: string | null;
  agency: string;
  call_sign: string | null;
  rank: string;
  unit: string | null;

  /** True for the earliest active claimant (the incident's `claimed_by_id`). */
  is_lead: boolean;

  /**
   * Responder's latest known location (Redis gps:last:<userId>, 90s TTL).
   * Null when they have no fresh ping.
   */
  current_location: LiveLocation | null;

  /**
   * Haversine distance (meters) from `current_location` to the incident.
   * Null when `current_location` is null.
   */
  current_distance_meters: number | null;
}

/**
 * Brief for a peer driver currently en route to / on scene at an incident.
 */
export interface IncidentPeerBrief {
  incident_id: string;
  user_id: string;
  status: PeerResponseStatus;
  distance_meters: number | null;
  notified_at: Date;
  responded_at: Date | null;
  f_name: string;
  l_name: string;
  avatar_url: string | null;
  current_location: LiveLocation | null;
  current_distance_meters: number | null;
}
