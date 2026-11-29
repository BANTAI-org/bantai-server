/**
 * Mirrors the `profile_change_status` PG enum (migration 022).
 * A request is created in 'pending' and transitions exactly once to
 * 'approved', 'rejected', or 'cancelled'.
 */
export type ProfileChangeStatus =
  'pending' | 'approved' | 'rejected' | 'cancelled';

export const PROFILE_CHANGE_STATUSES: readonly ProfileChangeStatus[] = [
  'pending',
  'approved',
  'rejected',
  'cancelled',
] as const;
