/**
 * Postgres: rich_data_audience
 * Audience(s) allowed to see the driver's rich data fields. Stored as a
 * multi-select array on d_profile.rich_data_audiences. Empty array = off
 * (only the driver sees their own data); ['all'] = every viewer.
 */
export enum RichDataAudienceEnum {
  ALL = 'all',
  ADMIN = 'admin',
  RESPONDER = 'responder',
  PEER = 'peer',
}
