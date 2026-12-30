import { TriggerSource } from '../enums/trigger-source.enum';
import { IncidentEvidenceItem } from '../types/evidence-item.type';
import { ThreatCategory } from '../enums/threat-category.enum';
import { ThreatLevel } from '../enums/threat-level.enum';
import { ThreatType } from '../enums/threat-type.enum';
import { IncidentSeverity } from '../enums/incident-severity.enum';
import { IncidentStatus } from '../enums/incident-status.enum';
import { IncidentOutcome } from '../enums/incident-outcome.enum';
import { GeoPoint } from '../../../common/interfaces/geo-location.interface';
import { DriverBrief } from './driver-brief.interface';
import {
  IncidentPeerBrief,
  IncidentResponderBrief,
} from './incident-participants.interface';

export interface IncidentEntity {
  id: string;

  /** NULL only for CENTER_MANUAL incidents (walk-in report, rider not registered). */
  driver_id: string | null;

  /** Enriched driver profile (victim details). */
  driver?: DriverBrief | null;

  device_id: string | null;
  location: GeoPoint;

  trigger_source: TriggerSource;
  confidence_level: number | null;
  evidence: IncidentEvidenceItem[];

  threat_category: ThreatCategory;
  threat_level: ThreatLevel;
  threat_type: ThreatType;
  severity: IncidentSeverity;
  status: IncidentStatus;
  outcome: IncidentOutcome;

  /** Lead claimant id (earliest active, rotated on stand-down). */
  claimed_by_id: string | null;
  claimed_at: Date | null;

  dispatched_at: Date | null;
  on_scene_at: Date | null;
  escalated_at: Date | null;
  resolved_at: Date | null;
  cancelled_at: Date | null;
  resolved_by_id: string | null;

  verified_by_id: string | null;
  verified_at: Date | null;
  verification_notes: string | null;

  /** Lead claimant brief — same as `claimants.find(c => c.is_lead)`. */
  responder?: IncidentResponderBrief | null;

  /**
   * All active claimants (CLAIMED / EN_ROUTE / ARRIVED), ordered by
   * `responded_at ASC, offered_at ASC`. Each entry has `is_lead: boolean`.
   * Stand-down claimants are excluded.
   */
  claimants?: IncidentResponderBrief[];

  /** Peers who are actively en_route or on_scene (with live locations). */
  peers?: IncidentPeerBrief[];

  created_at: Date;
  updated_at: Date;
  report_id?: string | null;
}
