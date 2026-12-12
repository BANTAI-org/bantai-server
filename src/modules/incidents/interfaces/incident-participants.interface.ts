import type { LiveLocation } from '../../redis/redis.service';
import type { PeerResponseStatus } from '../enums/peer-response-status.enum';

/**
 * Brief for the responder currently claimed to an incident.
 * Returned on enriched incidents so clients (map UI) can render
 * the responder pin with live distance.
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

  /**
   * Distance at notify time (historical).
   */
  distance_meters: number | null;

  notified_at: Date;
  responded_at: Date | null;

  f_name: string;
  l_name: string;
  avatar_url: string | null;

  /**
   * Peer's latest known location (Redis GPS).
   * Null when they have no fresh ping.
   */
  current_location: LiveLocation | null;

  /**
   * Haversine distance (meters) from `current_location` to the incident.
   * Null when `current_location` is null.
   */
  current_distance_meters: number | null;
}
