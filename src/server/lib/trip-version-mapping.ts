import "server-only";

import type Database from "better-sqlite3";
import type { PastCorrection } from "@/server/ai/types";
import { getDb } from "@/server/db/index";
import { getAllCategories } from "@/server/db/queries/categories";
import { tripVersionMemberIds } from "@/server/db/queries/trips";
import { detectKind } from "./transfers";
import {
  mappedCategoryId,
  type TripVersionIndex,
} from "@/lib/trips/trip-versions";

// SQLite's bound-parameter limit is far above this.
const CHUNK = 500;

/**
 * The rows among `ids` whose natural kind (`detectKind`) is not expense. A
 * trip version is an expense leaf and never signed, so such a row (a credit
 * flipped into a signed everyday category) must not move into it: it would
 * sit in an unsigned category of the other kind.
 */
export function rowsBarredFromTripVersions(
  db: Database.Database,
  workspaceId: number,
  ids: readonly number[]
): Set<number> {
  const barred = new Set<number>();
  const unique = [...new Set(ids)];
  for (let i = 0; i < unique.length; i += CHUNK) {
    const chunk = unique.slice(i, i + CHUNK);
    const rows = db
      .prepare(
        `SELECT id, description, provider, charged_amount AS chargedAmount
           FROM transactions
          WHERE workspace_id = ? AND id IN (${chunk.map(() => "?").join(",")})`
      )
      .all(workspaceId, ...chunk) as Array<{
      id: number;
      description: string;
      provider: string;
      chargedAmount: number;
    }>;
    for (const row of rows) {
      if (detectKind(row.description, row.provider, row.chargedAmount) !== "expense") {
        barred.add(row.id);
      }
    }
  }
  return barred;
}

/**
 * Applies the trip version rule to categorization results before they are
 * written: a trip member in an everyday category with a trip version gets the
 * version, a non-member in a trip version gets the everyday category. A row
 * whose natural kind is not expense keeps its everyday category. Only
 * `categoryId` changes, so the deciding route's source, confidence and review
 * flag stay as they were.
 */
export function mapToTripVersions<T extends { id: number; categoryId: number }>(
  workspaceId: number,
  updates: readonly T[],
  index: TripVersionIndex
): T[] {
  if (updates.length === 0 || index.versionOf.size === 0) return [...updates];
  const affected = updates.filter(
    (u) => index.everydayToVersion.has(u.categoryId) || index.versionOf.has(u.categoryId)
  );
  if (affected.length === 0) return [...updates];
  const nameById = new Map(
    getAllCategories(workspaceId).map((c) => [c.id, c.name] as const)
  );
  const members = tripVersionMemberIds(
    workspaceId,
    affected.map((u) => ({ id: u.id, categoryName: nameById.get(u.categoryId) ?? null }))
  );
  const barred = rowsBarredFromTripVersions(
    getDb(),
    workspaceId,
    affected
      .filter((u) => members.has(u.id) && index.everydayToVersion.has(u.categoryId))
      .map((u) => u.id)
  );
  return updates.map((u) => {
    if (barred.has(u.id)) return u;
    const categoryId = mappedCategoryId(u.categoryId, members.has(u.id), index);
    return categoryId === u.categoryId ? u : { ...u, categoryId };
  });
}

/**
 * Past corrections as the AI sees them: a trip version is shown under its
 * everyday name (the AI never picks trip versions), and a correction that
 * only moved a row between the two is dropped.
 */
export function everydayCorrections(
  corrections: readonly PastCorrection[],
  index: TripVersionIndex,
  categories: ReadonlyArray<{ id: number; name: string }>
): PastCorrection[] {
  const nameById = new Map(categories.map((c) => [c.id, c.name] as const));
  const everydayName = new Map<string, string>();
  for (const [versionId, everydayId] of index.versionOf) {
    const versionName = nameById.get(versionId);
    const name = nameById.get(everydayId);
    if (versionName && name) everydayName.set(versionName, name);
  }
  if (everydayName.size === 0) return [...corrections];
  return corrections
    .map((c) => ({
      ...c,
      wrongCategory: everydayName.get(c.wrongCategory) ?? c.wrongCategory,
      correctCategory: everydayName.get(c.correctCategory) ?? c.correctCategory,
    }))
    .filter((c) => c.wrongCategory !== c.correctCategory);
}
