import { DriverBrief } from '../interfaces/driver-brief.interface';
import { RichDataAudienceEnum } from '../enums/rich-data-audience.enum';

/** How the viewer relates to THIS incident, not just their account role. */
export interface DriverViewerRelation {
  isSelf?: boolean;
  /** Responder with an active claim on the incident. */
  isClaimant?: boolean;
  /** Super, or an admin of the command center it is escalated to. */
  isAdmin?: boolean;
  /** Peer driver who is en_route or on_scene. */
  isRespondingPeer?: boolean;
}

/**
 * The single rule for who gets the driver's personal details. A viewer must
 * take part in the incident AND be in the driver's chosen audience.
 */
export function canSeeDriverDetails(
  audiences: readonly string[],
  viewer: DriverViewerRelation,
): boolean {
  if (viewer.isSelf) return true;
  const takesPart =
    viewer.isClaimant || viewer.isAdmin || viewer.isRespondingPeer;
  if (!takesPart) return false;
  if (audiences.includes(RichDataAudienceEnum.ALL)) return true;
  return Boolean(
    (viewer.isClaimant && audiences.includes(RichDataAudienceEnum.RESPONDER)) ||
    (viewer.isAdmin && audiences.includes(RichDataAudienceEnum.ADMIN)) ||
    (viewer.isRespondingPeer && audiences.includes(RichDataAudienceEnum.PEER)),
  );
}

/**
 * What everyone else gets: enough to recognise the driver and vehicle.
 * Built field by field, so a new DriverBrief field is hidden by default.
 */
export function toIdentificationBrief(brief: DriverBrief): DriverBrief {
  return {
    user_id: brief.user_id,
    f_name: brief.f_name,
    l_name: brief.l_name,
    avatar_url: brief.avatar_url,
    vehicle_model: brief.vehicle_model,
    vehicle_color: brief.vehicle_color,
    m_name: null,
    m_number: null,
    blood_type: null,
    plate_number: null,
    date_of_birth: null,
    license_number: null,
    medical_conditions: null,
    emergency_contacts: null,
    service_provider: null,
    service_id: null,
    years_riding: null,
    visibility: 'minimal',
  };
}
