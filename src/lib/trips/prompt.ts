import { isTravelParentName } from "./membership";
import type { TransactionTripInfo, TripRef } from "./types";

type CategoryNode = {
  id: number;
  name: string;
  parentId: number | null;
  kind: string;
};

/**
 * A travel category is an expense leaf directly under the top-level
 * Trips & Travel group, so trip versions and user-added travel leaves count
 * too. Mirrors `isTravelCategory` in `loadTripTransactions`.
 */
export function isTravelCategory(
  categoryId: number | null,
  categories: readonly CategoryNode[]
): boolean {
  if (categoryId == null) return false;
  const category = categories.find((c) => c.id === categoryId);
  if (!category || category.parentId == null || category.kind !== "expense") return false;
  const parent = categories.find((c) => c.id === category.parentId);
  return (
    parent != null &&
    parent.parentId == null &&
    parent.kind === "expense" &&
    isTravelParentName(parent.name)
  );
}

/**
 * Suggestions to show after a category change, or null for no prompt. Only
 * rows moved into a travel category that landed in the needs-a-trip queue get
 * asked; a row already in a trip or marked "not a trip" is left alone.
 */
export function tripPromptSuggestions(
  isTravel: boolean,
  info: TransactionTripInfo | undefined
): TripRef[] | null {
  if (!isTravel) return null;
  if (info?.kind !== "queue") return null;
  return info.suggestions;
}
