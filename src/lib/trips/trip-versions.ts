// A trip version (for example "Trip Restaurants") is an expense leaf whose
// tripVersionOf points at its everyday leaf ("Restaurants"). Trip members use
// the trip version; everything else, and all learning, uses the everyday leaf.

import { isTravelParentName } from "./membership";

export type TripVersionIndex = {
  /** Trip version id to its everyday category id. */
  versionOf: Map<number, number>;
  /** Everyday category id to its trip version id. */
  everydayToVersion: Map<number, number>;
};

export function buildTripVersionIndex(
  categories: Array<{ id: number; tripVersionOf: number | null }>
): TripVersionIndex {
  const versionOf = new Map<number, number>();
  const everydayToVersion = new Map<number, number>();
  for (const { id, tripVersionOf } of categories) {
    if (tripVersionOf == null || tripVersionOf === id) continue;
    // The DB allows one version per everyday leaf; if the input breaks that,
    // the first one wins and later ones behave as ordinary leaves.
    if (everydayToVersion.has(tripVersionOf)) continue;
    everydayToVersion.set(tripVersionOf, id);
    versionOf.set(id, tripVersionOf);
  }
  return { versionOf, everydayToVersion };
}

/** The everyday category for an id: a trip version maps back, anything else is unchanged. */
export function everydayCategoryId(id: number, index: TripVersionIndex): number {
  return index.versionOf.get(id) ?? id;
}

/**
 * The category a row should hold given its trip membership: a member in an
 * everyday leaf with a trip version moves to the version, a non-member in a
 * trip version moves back to the everyday leaf, anything else is unchanged.
 */
export function mappedCategoryId(
  id: number,
  isTripMember: boolean,
  index: TripVersionIndex
): number {
  if (isTripMember) return index.everydayToVersion.get(id) ?? id;
  return index.versionOf.get(id) ?? id;
}

type TripVersionCandidate = {
  id: number;
  name: string;
  kind: string;
  parentId: number | null;
  tripVersionOf: number | null;
};

/**
 * Whether settings offer "Trip version of" for a category: an expense leaf
 * in the travel group that is not itself the everyday target of another trip
 * version. A category that already has a link keeps the control, so a link
 * made before this rule can still be cleared. The server accepts more; this
 * only keeps the choice where it makes sense.
 */
export function canOfferTripVersion(
  category: TripVersionCandidate,
  all: readonly TripVersionCandidate[]
): boolean {
  if (category.kind !== "expense") return false;
  if (category.tripVersionOf != null) return true;
  if (all.some((c) => c.parentId === category.id)) return false;
  if (all.some((c) => c.id !== category.id && c.tripVersionOf === category.id)) return false;
  const parent = all.find((c) => c.id === category.parentId);
  return (
    parent !== undefined &&
    parent.parentId == null &&
    parent.kind === "expense" &&
    isTravelParentName(parent.name)
  );
}
