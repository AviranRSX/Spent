import "server-only";

import { getDb } from "../db/index";

interface CategoryRow {
  id: number;
  name: string;
  kind: string;
  parentId: number | null;
  hasChildren: number;
}

const TRIP_PREFIX = "Trip ";

/**
 * Trip version name to everyday category name, for one workspace.
 *
 * Name rule: an expense category with a parent, named `Trip <X>`, where `<X>`
 * is a childless expense category of the workspace (top level or not) that is
 * not itself a trip version. `overrides` (trip version id to everyday id) wins
 * over the name rule and links leaves the rule misses; an override whose ids
 * are not expense categories of this workspace is ignored.
 */
export function loadTripVersions(workspaceId: number, overrides?: Map<number, number>): Map<string, string> {
  const rows = getDb()
    .prepare(
      `SELECT c.id, c.name, c.kind, c.parent_id AS parentId,
              EXISTS (SELECT 1 FROM categories ch WHERE ch.parent_id = c.id AND ch.workspace_id = c.workspace_id) AS hasChildren
         FROM categories c
        WHERE c.workspace_id = ? AND c.kind = 'expense'`
    )
    .all(workspaceId) as CategoryRow[];

  const byId = new Map(rows.map((r) => [r.id, r]));
  const leaves = new Map(rows.filter((r) => !r.hasChildren).map((r) => [r.name, r]));
  const isTripCandidate = (r: CategoryRow) => r.parentId !== null && r.name.startsWith(TRIP_PREFIX);

  const everydayId = new Map<number, number>();
  for (const r of rows) {
    if (!isTripCandidate(r)) continue;
    const target = leaves.get(r.name.slice(TRIP_PREFIX.length));
    if (target && target.id !== r.id) everydayId.set(r.id, target.id);
  }
  // `<X>` must not itself be a trip version (checked against the name rule's matches).
  const named = new Set(everydayId.keys());
  for (const [tripId, targetId] of [...everydayId]) {
    if (named.has(targetId)) everydayId.delete(tripId);
  }
  for (const [tripId, targetId] of overrides ?? []) {
    if (tripId !== targetId && byId.has(tripId) && byId.has(targetId)) everydayId.set(tripId, targetId);
  }

  const versions = new Map<string, string>();
  for (const [tripId, targetId] of everydayId) {
    versions.set((byId.get(tripId) as CategoryRow).name, (byId.get(targetId) as CategoryRow).name);
  }
  return versions;
}

/** The label a row is scored on: a trip version counts as its everyday category. */
export function scoringLabel(name: string, versions: Map<string, string>): string {
  return versions.get(name) ?? name;
}
