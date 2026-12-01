import type { Category, CategoryKind } from "@/lib/types";

type RowKind = "expense" | "income" | "transfer";

/** A row's kind follows its category, except transfers which stay transfers. */
export function kindForCategory(
  rowKind: RowKind,
  categoryKind: CategoryKind
): RowKind {
  return rowKind === "transfer" ? "transfer" : categoryKind;
}

/** Categories that are some other category's parent (parents hold no rows). */
function withoutParents(categories: Category[]): Category[] {
  const parentIds = new Set(
    categories.map((c) => c.parentId).filter((id): id is number => id != null)
  );
  return categories.filter((c) => !parentIds.has(c.id));
}

/**
 * Picker groups: same-kind categories, then a cross-kind section. Normally the
 * cross-kind section holds the signed leaf categories of the other kind. When
 * the row was moved away from its natural kind (`naturalKind`, from
 * `detectKind`), the section lists every leaf of the natural kind instead, so
 * the row can be moved back (`moveBack` is true).
 */
export function pickerCategories(
  rowKind: "expense" | "income",
  sameKind: Category[],
  otherKind: Category[],
  naturalKind?: RowKind | null
): { same: Category[]; crossKind: Category[]; moveBack: boolean } {
  const leaves = withoutParents(otherKind);
  const moveBack =
    naturalKind != null && naturalKind !== "transfer" && naturalKind !== rowKind;
  return {
    same: sameKind,
    crossKind: moveBack ? leaves : leaves.filter((c) => c.signed),
    moveBack,
  };
}
