/** Name of the newest migration file. A test keeps this equal to the last file in src/server/db/migrations. */
export const APP_SCHEMA_VERSION = "031_trip_version_colors.sql";

/** Oldest snapshot schema this build can still open. */
export const MIN_SNAPSHOT_SCHEMA_VERSION = "030_trip_versions.sql";
