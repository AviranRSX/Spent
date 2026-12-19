import "server-only";

import type Database from "better-sqlite3";
import { getDb } from "../db/index";
import { tripVersionMembers } from "../db/queries/trips";
import { queryTripVersionIndex } from "../lib/trip-version-index";
import {
  everydayCategoryId,
  mappedCategoryId,
  type TripVersionIndex,
} from "@/lib/trips/trip-versions";

// Membership is resolved per row, so candidates can be checked in chunks that
// stay well under SQLite's bound-parameter limit.
const CHUNK = 500;

type Candidate = { id: number; categoryId: number };

interface LinkedState {
  index: TripVersionIndex;
  candidates: Candidate[];
  /** Candidate row id to the confirmed trip it uses trip versions for. */
  members: Map<number, number>;
}

/**
 * Rows of the workspace in a linked category (an everyday leaf with a trip
 * version, or a trip version), optionally limited to some ids, with their
 * trip version membership. Null when the workspace has no valid links.
 */
function loadLinkedState(
  db: Database.Database,
  workspaceId: number,
  transactionIds?: readonly number[]
): LinkedState | null {
  const index = queryTripVersionIndex(db, workspaceId);
  if (index.versionOf.size === 0) return null;
  const linked = [...index.versionOf.keys(), ...index.everydayToVersion.keys()];
  const linkedList = linked.map(() => "?").join(",");
  const names = new Map(
    (
      db
        .prepare(`SELECT id, name FROM categories WHERE workspace_id = ? AND id IN (${linkedList})`)
        .all(workspaceId, ...linked) as Array<{ id: number; name: string }>
    ).map((c) => [c.id, c.name] as const)
  );
  const select = (ids: readonly number[] | null) =>
    db
      .prepare(
        `SELECT id, category_id AS categoryId FROM transactions
         WHERE workspace_id = ? AND category_id IN (${linkedList})
           ${ids ? `AND id IN (${ids.map(() => "?").join(",")})` : ""}`
      )
      .all(workspaceId, ...linked, ...(ids ?? [])) as Candidate[];

  const candidates: Candidate[] = [];
  if (transactionIds) {
    const unique = [...new Set(transactionIds)];
    for (let i = 0; i < unique.length; i += CHUNK) {
      candidates.push(...select(unique.slice(i, i + CHUNK)));
    }
  } else {
    candidates.push(...select(null));
  }

  const members = new Map<number, number>();
  for (let i = 0; i < candidates.length; i += CHUNK) {
    // The pipeline checks membership against the everyday category, so the
    // online-merchant test reads the same name here.
    const chunk = tripVersionMembers(
      workspaceId,
      candidates.slice(i, i + CHUNK).map((row) => ({
        id: row.id,
        categoryName: names.get(everydayCategoryId(row.categoryId, index)) ?? null,
      }))
    );
    for (const [id, tripId] of chunk) members.set(id, tripId);
  }
  return { index, candidates, members };
}

function applyMapping(
  db: Database.Database,
  workspaceId: number,
  state: LinkedState,
  only?: ReadonlySet<number>
): number {
  const update = db.prepare(
    `UPDATE transactions SET category_id = ?
     WHERE workspace_id = ? AND id = ? AND category_id = ?`
  );
  let moved = 0;
  for (const row of state.candidates) {
    if (only && !only.has(row.id)) continue;
    const target = mappedCategoryId(row.categoryId, state.members.has(row.id), state.index);
    if (target === row.categoryId) continue;
    moved += update.run(target, workspaceId, row.id, row.categoryId).changes;
  }
  return moved;
}

/**
 * Re-applies the trip version rule: a trip member in an everyday category
 * with a trip version moves to the version, a non-member in a trip version
 * moves back. Only `category_id` changes: source, confidence, review flag and
 * `category_decided_at` stay, and nothing is learned.
 *
 * With ids it checks only those rows (what assignment changes use). Without
 * ids it checks every linked row of the workspace, which also moves rows the
 * user placed in a trip version by hand; no route calls that form, it is kept
 * for an explicit maintenance pass.
 */
export function remapTripVersions(
  workspaceId: number,
  transactionIds?: readonly number[]
): { moved: number } {
  if (transactionIds && transactionIds.length === 0) return { moved: 0 };
  const db = getDb();
  return db.transaction((): { moved: number } => {
    const state = loadLinkedState(db, workspaceId, transactionIds);
    return { moved: state ? applyMapping(db, workspaceId, state) : 0 };
  })();
}

/**
 * Runs a trip write and the re-map in one transaction, so stored categories
 * never disagree with the trips they depend on: if the re-map fails, the trip
 * write is rolled back and the route returns an error.
 *
 * - `transactionIds`: re-map exactly these rows (assignment changes).
 * - Otherwise (trip create, edit, delete) only the affected rows are re-mapped:
 *   the trip's members before and after the write (`tripId`), plus any row
 *   whose membership changed, for example a row that became ambiguous between
 *   two overlapping trips. A row whose membership did not change keeps its
 *   category, so a manual label in a trip version on a non-member survives.
 * - `changed` skips the re-map when the write did nothing (not found, rejected).
 */
export function runTripWrite<T>(
  workspaceId: number,
  write: () => T,
  options: {
    transactionIds?: readonly number[];
    tripId?: (result: T) => number | null;
    changed?: (result: T) => boolean;
  } = {}
): T {
  const db = getDb();
  return db.transaction((): T => {
    if (options.transactionIds) {
      const result = write();
      if (options.changed?.(result) ?? true) {
        remapTripVersions(workspaceId, options.transactionIds);
      }
      return result;
    }
    const before = loadLinkedState(db, workspaceId);
    const result = write();
    if (!before || !(options.changed?.(result) ?? true)) return result;
    const after = loadLinkedState(db, workspaceId);
    if (!after) return result;
    const tripId = options.tripId?.(result) ?? null;
    const affected = new Set<number>();
    for (const row of after.candidates) {
      const was = before.members.get(row.id);
      const now = after.members.get(row.id);
      if (was !== now || (tripId !== null && (was === tripId || now === tripId))) {
        affected.add(row.id);
      }
    }
    applyMapping(db, workspaceId, after, affected);
    return result;
  })();
}
