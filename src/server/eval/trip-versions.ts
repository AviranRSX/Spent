import "server-only";

import { getDb } from "../db/index";

export interface TripVersionCategoryRow {
  id: number;
  name: string;
  kind: string;
  parentId: number | null;
  hasChildren: number;
  /** `categories.trip_version_of`; undefined when the database has no such column. */
  tripVersionOf?: number | null;
}

const TRIP_PREFIX = "Trip ";

/**
 * The name rule, for a database without `trip_version_of` (the same rule
 * migration 030 applies once): an expense category with a parent, named
 * `Trip <X>`, where `<X>` is a childless expense category of the workspace
 * (top level or not) that is not itself a `Trip ...` category with a parent.
 * Returns trip version id to everyday id.
 */
export function tripVersionIdsByName(rows: TripVersionCategoryRow[]): Map<number, number> {
  const isTripCandidate = (r: TripVersionCategoryRow) =>
    r.kind === "expense" && r.parentId !== null && r.name.startsWith(TRIP_PREFIX);
  const leaves = new Map(
    rows.filter((r) => r.kind === "expense" && !r.hasChildren && !isTripCandidate(r)).map((r) => [r.name, r])
  );
  const everydayId = new Map<number, number>();
  for (const r of rows) {
    if (!isTripCandidate(r) || r.hasChildren) continue;
    const target = leaves.get(r.name.slice(TRIP_PREFIX.length));
    if (target && target.id !== r.id) everydayId.set(r.id, target.id);
  }
  return everydayId;
}

function hasTripVersionColumn(): boolean {
  const columns = getDb().prepare("PRAGMA table_info(categories)").all() as { name: string }[];
  return columns.some((c) => c.name === "trip_version_of");
}

/**
 * Trip version name to everyday category name, for one workspace.
 *
 * Reads `categories.trip_version_of`; on a database without that column it
 * falls back to the name rule (`tripVersionIdsByName`). `overrides` (trip
 * version id to everyday id) wins over both; an override whose ids are not
 * expense categories of this workspace is ignored.
 */
export function loadTripVersions(workspaceId: number, overrides?: Map<number, number>): Map<string, string> {
  const withColumn = hasTripVersionColumn();
  const rows = getDb()
    .prepare(
      `SELECT c.id, c.name, c.kind, c.parent_id AS parentId,
              EXISTS (SELECT 1 FROM categories ch WHERE ch.parent_id = c.id AND ch.workspace_id = c.workspace_id) AS hasChildren
              ${withColumn ? ", c.trip_version_of AS tripVersionOf" : ""}
         FROM categories c
        WHERE c.workspace_id = ? AND c.kind = 'expense'`
    )
    .all(workspaceId) as TripVersionCategoryRow[];

  const byId = new Map(rows.map((r) => [r.id, r]));
  let everydayId: Map<number, number>;
  if (withColumn) {
    everydayId = new Map();
    for (const r of rows) {
      if (r.tripVersionOf != null && r.tripVersionOf !== r.id && byId.has(r.tripVersionOf)) {
        everydayId.set(r.id, r.tripVersionOf);
      }
    }
  } else {
    everydayId = tripVersionIdsByName(rows);
  }
  for (const [tripId, targetId] of overrides ?? []) {
    if (tripId !== targetId && byId.has(tripId) && byId.has(targetId)) everydayId.set(tripId, targetId);
  }

  const versions = new Map<string, string>();
  for (const [tripId, targetId] of everydayId) {
    versions.set((byId.get(tripId) as TripVersionCategoryRow).name, (byId.get(targetId) as TripVersionCategoryRow).name);
  }
  return versions;
}

/** The label a row is scored on: a trip version counts as its everyday category. */
export function scoringLabel(name: string, versions: Map<string, string>): string {
  return versions.get(name) ?? name;
}
