// A trip version (for example "Trip Restaurants") is an expense leaf whose
// tripVersionOf points at its everyday leaf ("Restaurants"). Trip members use
// the trip version; everything else, and all learning, uses the everyday leaf.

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
