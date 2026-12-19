import "server-only";

import { getDb } from "../db/index";
import { tripVersionMemberIds } from "../db/queries/trips";
import { queryTripVersionIndex } from "../lib/trip-version-index";
import { everydayCategoryId, mappedCategoryId } from "@/lib/trips/trip-versions";

// Membership is resolved per row, so candidates can be checked in chunks that
// stay well under SQLite's bound-parameter limit.
const CHUNK = 500;

/**
 * Re-applies the trip version rule after trip membership changed: a trip
 * member in an everyday category with a trip version moves to the version,
 * a non-member in a trip version moves back. Without ids it checks every row
 * of the workspace in a linked category; with ids, only those rows. Only
 * `category_id` changes: source, confidence, review flag and
 * `category_decided_at` stay, and nothing is learned.
 */
export function remapTripVersions(
  workspaceId: number,
  transactionIds?: readonly number[]
): { moved: number } {
  if (transactionIds && transactionIds.length === 0) return { moved: 0 };
  const db = getDb();
  return db.transaction((): { moved: number } => {
    const index = queryTripVersionIndex(db, workspaceId);
    if (index.versionOf.size === 0) return { moved: 0 };
    const linked = [...index.versionOf.keys(), ...index.everydayToVersion.keys()];
    const names = new Map(
      (
        db
          .prepare(
            `SELECT id, name FROM categories
             WHERE workspace_id = ? AND id IN (${linked.map(() => "?").join(",")})`
          )
          .all(workspaceId, ...linked) as Array<{ id: number; name: string }>
      ).map((c) => [c.id, c.name] as const)
    );

    const candidates: Array<{ id: number; categoryId: number }> = [];
    const select = (ids: readonly number[] | null) =>
      db
        .prepare(
          `SELECT id, category_id AS categoryId FROM transactions
           WHERE workspace_id = ?
             AND category_id IN (${linked.map(() => "?").join(",")})
             ${ids ? `AND id IN (${ids.map(() => "?").join(",")})` : ""}`
        )
        .all(workspaceId, ...linked, ...(ids ?? [])) as Array<{ id: number; categoryId: number }>;
    if (transactionIds) {
      const unique = [...new Set(transactionIds)];
      for (let i = 0; i < unique.length; i += CHUNK) {
        candidates.push(...select(unique.slice(i, i + CHUNK)));
      }
    } else {
      candidates.push(...select(null));
    }

    const update = db.prepare(
      `UPDATE transactions SET category_id = ?
       WHERE workspace_id = ? AND id = ? AND category_id = ?`
    );
    let moved = 0;
    for (let i = 0; i < candidates.length; i += CHUNK) {
      const chunk = candidates.slice(i, i + CHUNK);
      // The pipeline checks membership against the everyday category, so the
      // online-merchant test reads the same name here.
      const members = tripVersionMemberIds(
        workspaceId,
        chunk.map((row) => ({
          id: row.id,
          categoryName: names.get(everydayCategoryId(row.categoryId, index)) ?? null,
        }))
      );
      for (const row of chunk) {
        const target = mappedCategoryId(row.categoryId, members.has(row.id), index);
        if (target === row.categoryId) continue;
        moved += update.run(target, workspaceId, row.id, row.categoryId).changes;
      }
    }
    return { moved };
  })();
}

/**
 * Runs a trip write and the re-map in one transaction, so stored categories
 * never disagree with the trips they depend on: if the re-map fails, the trip
 * write is rolled back and the route returns an error instead of a half-done
 * change. `transactionIds` limits the re-map to rows whose membership changed;
 * `changed` skips it when the write did nothing (not found, rejected).
 */
export function runTripWrite<T>(
  workspaceId: number,
  write: () => T,
  options: {
    transactionIds?: readonly number[];
    changed?: (result: T) => boolean;
  } = {}
): T {
  return getDb().transaction((): T => {
    const result = write();
    if (options.changed?.(result) ?? true) {
      remapTripVersions(workspaceId, options.transactionIds);
    }
    return result;
  })();
}
