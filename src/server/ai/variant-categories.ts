import "server-only";

import type { Category, CategoryKind } from "@/lib/types";
import { getAllCategories } from "../db/queries/categories";
import type { PromptVariant } from "./prompt-variants";
import type { CategoryForCategorization } from "./types";

/**
 * The categories the AI may choose for rows of `kind`, shared by the
 * production pipeline and the benchmark runner so both send the same list:
 * the kind's categories, plus (V8, `crossKindSigned`) the other kind's signed
 * leaves, minus trip versions (`isTripVersion`), which the AI never sees.
 */
export function aiChoiceCategories(
  workspaceId: number,
  kind: CategoryKind,
  variant: Pick<PromptVariant, "crossKindSigned"> | null | undefined,
  isTripVersion: (category: Category) => boolean
): Category[] {
  const list = getAllCategories(workspaceId, kind);
  if (variant?.crossKindSigned) {
    const other = getAllCategories(workspaceId, kind === "expense" ? "income" : "expense");
    const parents = new Set(other.map((c) => c.parentId).filter((id): id is number => id !== null));
    for (const c of other) {
      if (c.signed && !parents.has(c.id)) list.push(c);
    }
  }
  return list.filter((c) => !isTripVersion(c));
}

/**
 * The prompt's category list: name and description, with a V4 override
 * appended to the category's own description. The database is not written.
 */
export function categoryPromptInput(
  categories: ReadonlyArray<Pick<Category, "name" | "description">>,
  overrides: Readonly<Record<string, string>> | null | undefined
): CategoryForCategorization[] {
  return categories.map((c) => {
    const extra =
      overrides && Object.prototype.hasOwnProperty.call(overrides, c.name) ? overrides[c.name] : null;
    return {
      name: c.name,
      description: extra === null ? c.description : c.description ? `${c.description} ${extra}` : extra,
    };
  });
}
