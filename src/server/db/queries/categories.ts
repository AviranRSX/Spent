import "server-only";

import { getDb } from "../index";
import type { Category, CategoryKind } from "@/lib/types";
import { detectKind } from "../../lib/transfers";

const CATEGORY_COLUMNS =
  "id, parent_id as parentId, name, color, icon, kind, budget_mode as budgetMode, description, signed, trip_version_of as tripVersionOf";

type CategoryRow = Omit<Category, "signed"> & { signed: number | boolean };

function toCategory(row: CategoryRow): Category {
  return { ...row, signed: Boolean(row.signed) };
}

export function getAllCategories(
  workspaceId: number,
  kind?: CategoryKind,
  opts?: { leavesOnly?: boolean }
): Category[] {
  const leavesOnly = opts?.leavesOnly === true;
  const whereParts: string[] = ["workspace_id = ?"];
  const params: unknown[] = [workspaceId];

  if (kind) {
    whereParts.push("kind = ?");
    params.push(kind);
  }
  if (leavesOnly) {
    whereParts.push(
      "id NOT IN (SELECT parent_id FROM categories WHERE parent_id IS NOT NULL)"
    );
  }

  const sql = `SELECT ${CATEGORY_COLUMNS} FROM categories WHERE ${whereParts.join(" AND ")} ORDER BY name`;
  return (getDb().prepare(sql).all(...params) as CategoryRow[]).map(toCategory);
}

export function getCategoryById(
  workspaceId: number,
  id: number
): Category | null {
  const row = getDb()
    .prepare(
      `SELECT ${CATEGORY_COLUMNS} FROM categories WHERE workspace_id = ? AND id = ?`
    )
    .get(workspaceId, id) as CategoryRow | undefined;
  return row ? toCategory(row) : null;
}

export function getCategoryByName(
  workspaceId: number,
  name: string,
  kind?: CategoryKind
): Category | null {
  const kindFilter = kind ? " AND kind = ?" : "";
  const params = kind ? [workspaceId, name, kind] : [workspaceId, name];
  const row = getDb()
    .prepare(
      `SELECT ${CATEGORY_COLUMNS} FROM categories WHERE workspace_id = ? AND name = ? COLLATE NOCASE${kindFilter}`
    )
    .get(...params) as CategoryRow | undefined;
  return row ? toCategory(row) : null;
}

/**
 * Returns the set of category ids that are parents (i.e., appear as
 * parent_id on at least one other category). Used to filter out parents
 * from AI categorization (AI must target leaves only) and to detect
 * whether a row is rendered as a rollup card on the dashboard.
 */
export function getParentIds(workspaceId: number): Set<number> {
  const rows = getDb()
    .prepare(
      "SELECT DISTINCT parent_id AS id FROM categories WHERE workspace_id = ? AND parent_id IS NOT NULL"
    )
    .all(workspaceId) as { id: number }[];
  return new Set(rows.map((r) => r.id));
}

export interface CategoryTreeNode {
  parent: Category;
  children: Category[];
}

export function getCategoryTree(
  workspaceId: number,
  kind?: CategoryKind
): { tree: CategoryTreeNode[]; orphans: Category[] } {
  const all = getAllCategories(workspaceId, kind);
  const parentIds = getParentIds(workspaceId);

  const tree: CategoryTreeNode[] = [];
  const orphans: Category[] = [];
  const childrenByParent = new Map<number, Category[]>();

  for (const c of all) {
    if (c.parentId != null) {
      const list = childrenByParent.get(c.parentId) ?? [];
      list.push(c);
      childrenByParent.set(c.parentId, list);
    }
  }

  for (const c of all) {
    if (c.parentId != null) continue;
    if (parentIds.has(c.id)) {
      tree.push({ parent: c, children: childrenByParent.get(c.id) ?? [] });
    } else {
      orphans.push(c);
    }
  }

  return { tree, orphans };
}

export function updateCategoryDescription(
  workspaceId: number,
  id: number,
  description: string | null
): boolean {
  const value = description == null ? null : description.trim() || null;
  const result = getDb()
    .prepare(
      "UPDATE categories SET description = ? WHERE workspace_id = ? AND id = ?"
    )
    .run(value, workspaceId, id);
  return result.changes > 0;
}

export function updateCategoryBudgetMode(
  workspaceId: number,
  id: number,
  mode: "budgeted" | "tracking"
): boolean {
  const result = getDb()
    .prepare(
      "UPDATE categories SET budget_mode = ? WHERE workspace_id = ? AND id = ?"
    )
    .run(mode, workspaceId, id);
  return result.changes > 0;
}

export type UpdateCategorySignedResult = "ok" | "not-found" | "holds-other-kind";

/**
 * Rows in a signed category whose natural kind (`detectKind`) is the other
 * kind: the category flipped them to its own kind.
 */
function flippedRows(
  workspaceId: number,
  category: Category
): { id: number; natural: "expense" | "income" }[] {
  const rows = getDb()
    .prepare(
      `SELECT id, description, provider, charged_amount AS amount FROM transactions
       WHERE workspace_id = ? AND category_id = ? AND kind = ?`
    )
    .all(workspaceId, category.id, category.kind) as {
    id: number;
    description: string;
    provider: string;
    amount: number;
  }[];
  const flipped: { id: number; natural: "expense" | "income" }[] = [];
  for (const row of rows) {
    const natural = detectKind(row.description, row.provider, row.amount);
    if (natural !== "transfer" && natural !== category.kind) {
      flipped.push({ id: row.id, natural });
    }
  }
  return flipped;
}

/**
 * Turns "counts both ways" on or off. Turning it off is refused while the
 * category still holds rows it flipped from the other kind: they would be
 * stranded in a category that can no longer hold them.
 */
export function updateCategorySigned(
  workspaceId: number,
  id: number,
  signed: boolean
): UpdateCategorySignedResult {
  const db = getDb();
  const category = getCategoryById(workspaceId, id);
  if (!category) return "not-found";
  if (!signed && category.signed && flippedRows(workspaceId, category).length > 0) {
    return "holds-other-kind";
  }
  db.prepare("UPDATE categories SET signed = ? WHERE workspace_id = ? AND id = ?")
    .run(signed ? 1 : 0, workspaceId, id);
  return "ok";
}

export function setBudgetModesBulk(
  workspaceId: number,
  budgetedIds: number[]
): void {
  const db = getDb();
  db.transaction(() => {
    db.prepare(
      "UPDATE categories SET budget_mode = 'tracking' WHERE workspace_id = ? AND kind = 'expense'"
    ).run(workspaceId);
    if (budgetedIds.length === 0) return;
    const placeholders = budgetedIds.map(() => "?").join(",");
    db.prepare(
      `UPDATE categories SET budget_mode = 'budgeted' WHERE workspace_id = ? AND id IN (${placeholders})`
    ).run(workspaceId, ...budgetedIds);
  })();
}

export type SetParentResult =
  | { ok: true; category: Category }
  | {
      ok: false;
      reason:
        | "not-found"
        | "target-not-found"
        | "not-leaf-target"
        | "kind-mismatch"
        | "child-has-children"
        | "self-parent";
    };

/**
 * Moves a category under a new parent (or to top-level when parentId is null).
 * Enforces the 2-level invariant:
 *  - target parent must itself be top-level (parent_id IS NULL)
 *  - the child being reassigned must not itself have any children
 *  - kinds must match (expense vs income trees stay separate)
 */
export function setCategoryParent(
  workspaceId: number,
  childId: number,
  parentId: number | null
): SetParentResult {
  const db = getDb();
  const child = getCategoryById(workspaceId, childId);
  if (!child) return { ok: false, reason: "not-found" };

  if (parentId != null) {
    if (parentId === childId) return { ok: false, reason: "self-parent" };

    const target = getCategoryById(workspaceId, parentId);
    if (!target) return { ok: false, reason: "target-not-found" };
    if (target.parentId !== null) {
      return { ok: false, reason: "not-leaf-target" };
    }
    if (target.kind !== child.kind) {
      return { ok: false, reason: "kind-mismatch" };
    }

    const hasOwnChildren = db
      .prepare(
        "SELECT 1 FROM categories WHERE workspace_id = ? AND parent_id = ? LIMIT 1"
      )
      .get(workspaceId, childId);
    if (hasOwnChildren) {
      return { ok: false, reason: "child-has-children" };
    }
  }

  db.transaction(() => {
    db.prepare(
      "UPDATE categories SET parent_id = ? WHERE workspace_id = ? AND id = ?"
    ).run(parentId, workspaceId, childId);
    clearStaleTripVersionLinks(workspaceId);
  })();

  const updated = getCategoryById(workspaceId, childId);
  return { ok: true, category: updated as Category };
}

/**
 * Clears `trip_version_of` on every link of the workspace that a move or a new
 * child broke: the trip version must have a parent and no children, and the
 * everyday target must have no children. Run inside the write's transaction.
 */
function clearStaleTripVersionLinks(workspaceId: number): void {
  getDb()
    .prepare(
      `UPDATE categories SET trip_version_of = NULL
        WHERE workspace_id = ?
          AND trip_version_of IS NOT NULL
          AND (
            parent_id IS NULL
            OR EXISTS (SELECT 1 FROM categories c WHERE c.workspace_id = categories.workspace_id AND c.parent_id = categories.id)
            OR EXISTS (SELECT 1 FROM categories c WHERE c.workspace_id = categories.workspace_id AND c.parent_id = categories.trip_version_of)
          )`
    )
    .run(workspaceId);
}

export type SetTripVersionOfResult =
  | { ok: true }
  | { ok: false; reason: "not-leaf" | "not-expense" | "already-has-version" | "self" | "not-found" };

/**
 * Links a trip-only leaf (`id`) to the everyday category it stands for on a
 * trip, or unlinks it when `everydayId` is null. The trip version is an
 * expense leaf with a parent; the everyday category is an expense leaf (top
 * level or not). Links never chain: a trip version is not an everyday target,
 * and an everyday target is not a trip version (both refused as "not-leaf").
 */
export function setTripVersionOf(
  workspaceId: number,
  id: number,
  everydayId: number | null
): SetTripVersionOfResult {
  const db = getDb();
  const trip = getCategoryById(workspaceId, id);
  if (!trip) return { ok: false, reason: "not-found" };

  if (everydayId != null) {
    const everyday = getCategoryById(workspaceId, everydayId);
    if (!everyday) return { ok: false, reason: "not-found" };
    if (everydayId === id) return { ok: false, reason: "self" };
    if (trip.kind !== "expense" || everyday.kind !== "expense") {
      return { ok: false, reason: "not-expense" };
    }
    const hasChildren = db.prepare(
      "SELECT 1 FROM categories WHERE workspace_id = ? AND parent_id = ? LIMIT 1"
    );
    const isEverydayTarget = db.prepare(
      "SELECT 1 FROM categories WHERE workspace_id = ? AND trip_version_of = ? AND id <> ? LIMIT 1"
    );
    if (
      trip.parentId === null ||
      hasChildren.get(workspaceId, id) ||
      isEverydayTarget.get(workspaceId, id, everydayId) ||
      hasChildren.get(workspaceId, everydayId) ||
      everyday.tripVersionOf !== null
    ) {
      return { ok: false, reason: "not-leaf" };
    }
    if (isEverydayTarget.get(workspaceId, everydayId, id)) {
      return { ok: false, reason: "already-has-version" };
    }
  }

  if (everydayId == null) {
    db.prepare(
      "UPDATE categories SET trip_version_of = NULL WHERE workspace_id = ? AND id = ?"
    ).run(workspaceId, id);
  } else {
    // A trip version takes its everyday category's color, so trip breakdowns
    // keep the colors the household knows. Unlinking keeps the color.
    db.prepare(
      `UPDATE categories
       SET trip_version_of = ?,
           color = (SELECT color FROM categories WHERE workspace_id = ? AND id = ?)
       WHERE workspace_id = ? AND id = ?`
    ).run(everydayId, workspaceId, everydayId, workspaceId, id);
  }
  return { ok: true };
}

/**
 * Creates a new top-level (parent-eligible) category. Color is picked
 * deterministically when not supplied. Throws if a category with the same
 * name already exists in the workspace (UNIQUE constraint).
 */
export function createParentCategory(
  workspaceId: number,
  input: {
    name: string;
    kind: CategoryKind;
    color?: string;
    icon?: string;
    description?: string | null;
  }
): Category {
  const trimmed = input.name.trim();
  const color = input.color ?? pickColor(trimmed.toLowerCase());
  const icon = input.icon ?? "circle-dot";
  const description = input.description?.trim() || null;

  const result = getDb()
    .prepare(
      "INSERT INTO categories (workspace_id, parent_id, name, color, icon, kind, description) VALUES (?, NULL, ?, ?, ?, ?, ?)"
    )
    .run(workspaceId, trimmed, color, icon, input.kind, description);

  return {
    id: Number(result.lastInsertRowid),
    parentId: null,
    name: trimmed,
    color,
    icon,
    kind: input.kind,
    budgetMode: "budgeted",
    description,
    signed: false,
    tripVersionOf: null,
  };
}

/**
 * Hard-coded parent assignments for the seeded expense categories. Mirrors
 * migrations 017_seed_category_parents.sql, 025_trips.sql, 026_hotels.sql and 027_activities.sql so that AI-proposed categories
 * with names matching a known leaf get auto-grouped at creation time. New
 * names (truly novel proposals) stay as orphan leaves; the user can either
 * leave them ungrouped or reassign in Settings.
 */
export const SEEDED_CATEGORY_PARENTS: Record<string, string> = {
  Groceries: "Food",
  Restaurants: "Food",
  "Coffee & Cafes": "Food",
  Transport: "Transportation",
  Travel: "Trips & Travel",
  Flights: "Trips & Travel",
  Hotels: "Trips & Travel",
  Activities: "Trips & Travel",
  "Travel Insurance": "Trips & Travel",
  Shopping: "Lifestyle",
  Entertainment: "Lifestyle",
  "Personal Care": "Lifestyle",
  "Sports & Hobbies": "Lifestyle",
  "Bills & Utilities": "Home & Bills",
  Home: "Home & Bills",
  Insurance: "Home & Bills",
  Subscriptions: "Home & Bills",
  Health: "Health & Family",
  Education: "Health & Family",
  "Kids & Childcare": "Health & Family",
  "Pet Care": "Health & Family",
  "Cash & ATM": "Money Movement",
  Transfers: "Money Movement",
  "Gifts & Donations": "Money Movement",
  "Fees & Taxes": "Money Movement",
};

// Palette for AI-proposed new categories. Distinct hues, none colliding
// with the 16 seeded category colors. Picked deterministically via a hash
// of the category name so the same proposal always gets the same color.
// Chroma matched to the L2 buttercream lift.
const NEW_CATEGORY_PALETTE = [
  "#A4C386", // light olive
  "#E7A875", // sandy orange
  "#65C1D1", // light cyan-blue
  "#D692BF", // bright pink
  "#9186D1", // medium violet
  "#73C4A8", // jade
  "#7D90CA", // dusty indigo
  "#A2ABBB", // medium slate
  "#BF9ED9", // mauve
  "#92D5B7", // mint
  "#D6C480", // sand gold
  "#BFB89B", // sage tan
] as const;

function pickColor(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) | 0;
  }
  const idx = Math.abs(hash) % NEW_CATEGORY_PALETTE.length;
  return NEW_CATEGORY_PALETTE[idx];
}

/**
 * Create a category if it doesn't already exist (case-insensitive).
 * Returns the category record (existing or newly created). When the name
 * appears in SEEDED_CATEGORY_PARENTS, the new row is auto-attached to the
 * matching parent in the same workspace. Otherwise the category is a
 * top-level leaf; the user can reassign later via Settings.
 */
export function ensureCategory(
  workspaceId: number,
  name: string,
  icon = "circle-dot",
  kind: CategoryKind = "expense"
): Category {
  const trimmed = name.trim();
  const existing = getCategoryByName(workspaceId, trimmed, kind);
  if (existing) return existing;

  const parentName = SEEDED_CATEGORY_PARENTS[trimmed];
  let parentId: number | null = null;
  if (parentName && kind === "expense") {
    const parent = getCategoryByName(workspaceId, parentName, "expense");
    if (parent && parent.parentId === null) parentId = parent.id;
  }

  const color = pickColor(trimmed.toLowerCase());
  const db = getDb();
  const result = db.transaction(() => {
    const inserted = db
      .prepare(
        "INSERT INTO categories (workspace_id, parent_id, name, color, icon, kind) VALUES (?, ?, ?, ?, ?, ?)"
      )
      .run(workspaceId, parentId, trimmed, color, icon, kind);
    // The parent may have been a childless everyday target until now.
    if (parentId !== null) clearStaleTripVersionLinks(workspaceId);
    return inserted;
  })();

  return {
    id: Number(result.lastInsertRowid),
    parentId,
    name: trimmed,
    color,
    icon,
    kind,
    budgetMode: "budgeted",
    description: null,
    signed: false,
    tripVersionOf: null,
  };
}

export interface CategoryChildRef {
  id: number;
  name: string;
}

export function listCategoryChildren(
  workspaceId: number,
  parentId: number
): CategoryChildRef[] {
  return getDb()
    .prepare(
      `SELECT id, name FROM categories
       WHERE workspace_id = ? AND parent_id = ?
       ORDER BY name COLLATE NOCASE`
    )
    .all(workspaceId, parentId) as CategoryChildRef[];
}

export type DeleteCategoryResult =
  | { ok: true; deletedCategoryId: number; unassignedTransactionCount: number }
  | {
      ok: false;
      reason: "not-found" | "has-children";
      children?: CategoryChildRef[];
    };

export function deleteCategory(
  workspaceId: number,
  categoryId: number
): DeleteCategoryResult {
  const db = getDb();
  const category = getCategoryById(workspaceId, categoryId);
  if (!category) {
    return { ok: false, reason: "not-found" };
  }

  const children = listCategoryChildren(workspaceId, categoryId);
  if (children.length > 0) {
    return { ok: false, reason: "has-children", children };
  }

  const txnCountRow = db
    .prepare(
      "SELECT COUNT(*) as count FROM transactions WHERE workspace_id = ? AND category_id = ?"
    )
    .get(workspaceId, categoryId) as { count: number };

  // Rows a signed category flipped to its kind go back to their natural kind.
  // Only a signed category flips rows (transfers never flip), so a mismatch
  // in an unsigned category is a manual kind change and is kept.
  const flipped = category.signed ? flippedRows(workspaceId, category) : [];

  const run = db.transaction(() => {
    const resetKind = db.prepare(
      "UPDATE transactions SET kind = ? WHERE workspace_id = ? AND id = ?"
    );
    for (const row of flipped) resetKind.run(row.natural, workspaceId, row.id);

    db.prepare(
      `UPDATE transactions
       SET category_id = NULL, category_source = NULL, updated_at = datetime('now')
       WHERE workspace_id = ? AND category_id = ?`
    ).run(workspaceId, categoryId);

    // The foreign key's ON DELETE SET NULL does the same, but only where
    // foreign keys are enforced; the phone's copy does not rely on that.
    db.prepare(
      "UPDATE categories SET trip_version_of = NULL WHERE workspace_id = ? AND trip_version_of = ?"
    ).run(workspaceId, categoryId);

    db.prepare("DELETE FROM budgets WHERE category_id = ?").run(categoryId);
    db.prepare(
      "DELETE FROM merchant_categories WHERE workspace_id = ? AND category_id = ?"
    ).run(workspaceId, categoryId);

    db.prepare(
      "DELETE FROM categories WHERE workspace_id = ? AND id = ?"
    ).run(workspaceId, categoryId);
  });

  run();

  return {
    ok: true,
    deletedCategoryId: categoryId,
    unassignedTransactionCount: txnCountRow.count,
  };
}
