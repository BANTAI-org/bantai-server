import { GeoPoint } from '../../../common/interfaces/geo-location.interface';
import { EscalationReason } from '../enums/escalation-reason.enum';
import { IncidentSeverity } from '../enums/incident-severity.enum';
import { IncidentStatus } from '../enums/incident-status.enum';
import { PeerResponseStatus } from '../enums/peer-response-status.enum';
import { ReportStatus } from '../enums/report-status.enum';
import { ThreatCategory } from '../enums/threat-category.enum';
import { ThreatLevel } from '../enums/threat-level.enum';
import { ThreatType } from '../enums/threat-type.enum';
import { TriggerSource } from '../enums/trigger-source.enum';
import { DriverBrief } from '../interfaces/driver-brief.interface';
import {
  IncidentPeerBrief,
  IncidentResponderBrief,
} from '../interfaces/incident-participants.interface';

export const IncidentEvents = {
  CREATED: 'incident.created',
  STATUS_CHANGED: 'incident.status_changed',
  ESCALATED: 'incident.escalated',
  VERIFIED: 'incident.verified',
  THREAT_LEVEL_CHANGED: 'incident.threat_level_changed',
  PEER_RESPONDED: 'incident.peer_responded',
  SEVERITY_CHANGED: 'incident.severity_changed',
  PEER_STAND_DOWN: 'incident.peer_stand_down',
  TRACKING_UPDATED: 'incident.tracking_updated',
} as const;

export const ReportEvents = {
  STATUS_CHANGED: 'report.status_changed',
} as const;

export const Rooms = {
  user: (userId: string) => `user:${userId}`,
  role: (role: string) => `role:${role}`,
  commandCenter: (id: string) => `cc:${id}`,
  incident: (id: string) => `incident:${id}`,
} as const;

export interface IncidentBasePayload {
  incidentId: string;
  driverId: string | null;
  /** Lead claimant (earliest active). Kept for backward compat. */
  claimedById: string | null;
  /** All active claimants, ordered by claim time. Each carries `is_lead`. */
  claimants: IncidentResponderBrief[];
  updatedAt: string;

  status: IncidentStatus;
  location: GeoPoint;
  created_at: Date;
  claimed_at: Date | null;
  on_scene_at: Date | null;

  driver: DriverBrief | null;
  /** Lead claimant brief (backward compat — same as `claimants[is_lead]`). */
  responder: IncidentResponderBrief | null;
  peers: IncidentPeerBrief[];
}

export interface IncidentCreatedEvent extends IncidentBasePayload {
  triggerSource: TriggerSource;
  threatType: ThreatType;
  threatCategory: ThreatCategory;
  severity: IncidentSeverity | null;
}

export type IncidentStatusChangedEvent = IncidentBasePayload;

export interface IncidentVerifiedEvent extends IncidentBasePayload {
  verifiedById: string;
}

export interface IncidentThreatLevelChangedEvent extends IncidentBasePayload {
  threatLevel: ThreatLevel;
}

export interface IncidentSeverityChangedEvent extends IncidentBasePayload {
  severity: IncidentSeverity;
}

export interface IncidentEscalatedEvent extends IncidentBasePayload {
  escalationId: string;
  commandCenterId: string;
  reason: EscalationReason;
}

export interface IncidentPeerRespondedEvent extends IncidentBasePayload {
  peerDriverId: string;
  peerStatus: PeerResponseStatus;
}

export type PeerStandDownReason =
  'severity_changed' | 'threat_level_changed' | 'incident_closed';

export interface IncidentPeerStandDownEvent {
  incidentId: string;
  peerDriverId: string;
  reason: PeerStandDownReason;
  updatedAt: string;
}

export interface ReportStatusChangedEvent {
  reportId: string;
  incidentId: string;
  commandCenterId: string;
  status: ReportStatus;
  assignedReporterId: string | null;
  reviewedById: string | null;
  updatedAt: string;
}

export interface IncidentTrackingUpdatedEvent {
  incidentId: string;
  responderId: string;
  responderName: string | null;
  distanceMeters: number;
  etaSeconds: number;
  lastSeenAt: string;
  computedAt: string;
}
