/**
 * The exact set of fields a responder may request a change to. Mirrors
 * `is_valid_profile_change(jsonb)` from migration 022 — any key outside
 * this set causes the DB CHECK to reject the row.
 *
 * Semantics per field:
 *   - property absent  -> field not being changed
 *   - property `null`  -> field being cleared (DB writes NULL), where allowed
 *   - property value   -> field being changed to that value
 */
export interface ProfileChangeDiff {
  f_name?: string;
  l_name?: string;
  m_name?: string | null;
  email?: string;
  m_number?: string | null;
  avatar_url?: string | null;
  call_sign?: string | null;
  rank?: string;
  unit?: string | null;
}
