import "server-only";

import type { PastCorrection } from "@/server/ai/types";
import { getAllCategories } from "@/server/db/queries/categories";
import { tripVersionMemberIds } from "@/server/db/queries/trips";
import {
  mappedCategoryId,
  type TripVersionIndex,
} from "@/lib/trips/trip-versions";

/**
 * Applies the trip version rule to categorization results before they are
 * written: a trip member in an everyday category with a trip version gets the
 * version, a non-member in a trip version gets the everyday category. Only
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
  return updates.map((u) => {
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
