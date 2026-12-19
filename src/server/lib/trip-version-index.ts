import "server-only";

import type Database from "better-sqlite3";
import { getDb } from "../db/index";
import {
  buildTripVersionIndex,
  type TripVersionIndex,
} from "../../lib/trips/trip-versions";

/**
 * The workspace's trip version links. A link counts only while both ends are
 * childless expense categories of the workspace: a category that was moved or
 * given children keeps a stale `trip_version_of` until settings clear it, and
 * a stale link must not map rows. Every caller (pipeline, AI prompt, learning,
 * history vote) loads the index here so they agree on which links are valid.
 */
export function queryTripVersionIndex(
  db: Database.Database,
  workspaceId: number
): TripVersionIndex {
  const links = db
    .prepare(
      `SELECT v.id, v.trip_version_of AS tripVersionOf
         FROM categories v
         JOIN categories e
           ON e.id = v.trip_version_of
          AND e.workspace_id = v.workspace_id
        WHERE v.workspace_id = ?
          AND v.kind = 'expense'
          AND e.kind = 'expense'
          AND NOT EXISTS (SELECT 1 FROM categories c WHERE c.workspace_id = v.workspace_id AND c.parent_id = v.id)
          AND NOT EXISTS (SELECT 1 FROM categories c WHERE c.workspace_id = v.workspace_id AND c.parent_id = e.id)
        ORDER BY v.id`
    )
    .all(workspaceId) as Array<{ id: number; tripVersionOf: number }>;
  return buildTripVersionIndex(links);
}

export function loadTripVersionIndex(workspaceId: number): TripVersionIndex {
  return queryTripVersionIndex(getDb(), workspaceId);
}
