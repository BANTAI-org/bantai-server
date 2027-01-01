import { IncidentEntity } from '../interfaces/incident-entity.interface';
// import { IncidentSeverity } from '../enums/incident-severity.enum';
// import { ThreatCategory } from '../enums/threat-category.enum';
// import { ThreatLevel } from '../enums/threat-level.enum';
// import { ThreatType } from '../enums/threat-type.enum';
import { PeerResponseStatus } from '../enums/peer-response-status.enum';

/**
 * MUST stay in step with peerEligibleSql() in the incident repository, which
 * stands down peers in the same statement as the change that made the incident
 * ineligible. A test compares the two over every combination.
 *
 * Peer-eligibility rule (all four must hold):
 *   1. Not a weapon         — threat_type NOT IN (GUN, BLADE)
 *   2. ASSIST category      — no adversary
 *   3. Severity in {MINOR, UNKNOWN} — MINOR: light/none; UNKNOWN: not yet
 *      assessed, assumed safe-enough until someone on scene says otherwise.
 *      SERIOUS / CRITICAL still need a responder.
 *   4. Threat level in {CLEAR, ACTIVE_THREAT} — an ASSIST incident that has
 *      been flagged ACTIVE_THREAT is still peer-eligible (no adversary by
 *      category). DE_ESCALATED is excluded — that level implies someone is
 *      already actively defusing a situation.
 */

/**
 * Peer-help eligibility has been removed as a gate — peers have free reign
 * on peer-help: any incident type (GUN, BLADE, HAZARD, CRITICAL,
 * high-severity collision) is open to peer response.
 *
 * Kept for API compatibility with existing callers (PeerDispatchService,
 * IncidentService.recordPeerResponse). Always returns true.
 *
 * The matching SQL predicate (`peerEligibleSql` in incidents.repository.ts)
 * is now `TRUE` as well, so the STAND_DOWN_INELIGIBLE_PEERS CTE never fires.
 * They must stay in lockstep — the parity test compares them over every
 * combination.
 */
export function isPeerHelpEligible(
  incident: Pick<
    IncidentEntity,
    'threat_type' | 'threat_category' | 'severity' | 'threat_level'
  >,
): boolean {
  // const isWeapon =
  //   incident.threat_type === ThreatType.GUN ||
  //   incident.threat_type === ThreatType.BLADE;
  // return (
  //   !isWeapon &&
  //   incident.threat_category === ThreatCategory.ASSIST &&
  //   (incident.severity === IncidentSeverity.MINOR ||
  //     incident.severity === IncidentSeverity.UNKNOWN) &&
  //   (incident.threat_level === ThreatLevel.CLEAR ||
  //     incident.threat_level === ThreatLevel.ACTIVE_THREAT)
  // );
  if (!incident) {
    return false;
  }
  return true;
}

/** Heading to the scene or being there, as opposed to just seeing the alert. */
export function isPhysicalPeerResponse(status: PeerResponseStatus): boolean {
  const value: string = status;
  return value === 'en_route' || value === 'on_scene';
}
