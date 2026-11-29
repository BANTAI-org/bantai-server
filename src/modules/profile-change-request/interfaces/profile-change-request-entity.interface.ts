import { ProfileChangeDiff } from '../types/profile-change-diff.type';
import { ProfileChangeStatus } from '../types/profile-change-status.type';

/**
 * Flat projection of `responder_profile_change_request` joined to the
 * responder's `user_account` and `r_profile`, and the reviewer's
 * `user_account` (if any).
 */
export interface ProfileChangeRequestEntity {
  id: string;
  responderId: string;
  commandCenterId: string;
  changes: ProfileChangeDiff;
  reason: string | null;
  status: ProfileChangeStatus;
  submittedAt: Date;
  reviewedById: string | null;
  reviewedAt: Date | null;
  reviewerNotes: string | null;

  // Joined responder identity + professional fields (current values).
  responderFirstName: string;
  responderLastName: string;
  responderMiddleName: string | null;
  responderEmail: string;
  responderMobileNumber: string | null;
  responderAvatarUrl: string | null;
  responderAgency: string;
  responderCallSign: string | null;
  responderRank: string;
  responderUnit: string | null;

  // Joined reviewer identity (populated once reviewed, NULL while pending).
  reviewerFirstName: string | null;
  reviewerLastName: string | null;
}
