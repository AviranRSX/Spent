import "server-only";

import { getDb } from "../index";
import {
  ensureCategory,
  getCategoryByName,
  setCategoryParent,
  updateCategoryBudgetMode,
  updateCategoryDescription,
  updateCategorySigned,
} from "./categories";
import type { Category, CategoryKind } from "@/lib/types";
import type { LedgerRole, LedgerRow } from "@/lib/real-estate/ledger";
import type {
  Property,
  PropertyDetail,
  PropertyEntry,
  PropertyEntryInput,
  PropertyInput,
  PropertyPatch,
} from "@/lib/real-estate/types";

type PropertyRow = { id: number; name: string; purchaseDate: string | null; details: string | null };

function parseDetails(raw: string | null): PropertyDetail[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (d): d is PropertyDetail =>
        !!d && typeof d === "object" && typeof d.label === "string" && typeof d.value === "string"
    );
  } catch {
    return [];
  }
}

function toProperty(row: PropertyRow): Property {
  return {
    id: row.id,
    name: row.name,
    purchaseDate: row.purchaseDate,
    details: parseDetails(row.details),
  };
}

const PROPERTY_COLUMNS = "id, name, purchase_date AS purchaseDate, details";

function getPropertyById(workspaceId: number, id: number): Property | null {
  const row = getDb()
    .prepare(`SELECT ${PROPERTY_COLUMNS} FROM properties WHERE workspace_id = ? AND id = ?`)
    .get(workspaceId, id) as PropertyRow | undefined;
  return row ? toProperty(row) : null;
}

/** v1 shows one property per workspace: the first one created. */
export function getProperty(workspaceId: number): Property | null {
  const row = getDb()
    .prepare(`SELECT ${PROPERTY_COLUMNS} FROM properties WHERE workspace_id = ? ORDER BY id LIMIT 1`)
    .get(workspaceId) as PropertyRow | undefined;
  return row ? toProperty(row) : null;
}

const REAL_ESTATE_DESCRIPTION =
  "Rollup of the rental property's costs: its mortgage and property expenses. Not the home the household lives in.";
const MORTGAGE_DESCRIPTION =
  "Mortgage payments on the rental property. Not rent or housing costs for the home the household lives in.";
const PROPERTY_EXPENSES_DESCRIPTION =
  "Costs of the rental property: repairs, maintenance, property insurance, fees and taxes. Not costs of the home the household lives in.";
const RENT_DESCRIPTION =
  "Rent received from tenants of the rental property, net of rebates and refunds to tenants.";

/**
 * Finds a category by name or creates it. Settings (description, tracking,
 * parent) are applied only to a category created here, so an existing one
 * keeps what the user chose for it.
 */
function findOrCreate(
  workspaceId: number,
  name: string,
  kind: CategoryKind,
  icon: string,
  description: string,
  parentId: number | null
): Category {
  const existing = getCategoryByName(workspaceId, name, kind);
  if (existing) return existing;
  const created = ensureCategory(workspaceId, name, icon, kind);
  updateCategoryDescription(workspaceId, created.id, description);
  updateCategoryBudgetMode(workspaceId, created.id, "tracking");
  if (parentId != null) setCategoryParent(workspaceId, created.id, parentId);
  return created;
}

/**
 * Creates a property and, in the same transaction, its categories (skipping
 * names that exist) and their links. Rent is always marked signed so it can
 * hold rebates and refunds to tenants.
 */
export function createProperty(workspaceId: number, input: PropertyInput): Property {
  const db = getDb();
  return db.transaction(() => {
    const result = db
      .prepare("INSERT INTO properties (workspace_id, name, purchase_date, details) VALUES (?, ?, ?, '[]')")
      .run(workspaceId, input.name, input.purchaseDate);
    const propertyId = Number(result.lastInsertRowid);

    const parent = findOrCreate(workspaceId, "Real Estate", "expense", "home", REAL_ESTATE_DESCRIPTION, null);
    const parentId = parent.parentId === null ? parent.id : null;
    const mortgage = findOrCreate(workspaceId, "Mortgage", "expense", "banknote", MORTGAGE_DESCRIPTION, parentId);
    const expenses = findOrCreate(
      workspaceId, "Property Expenses", "expense", "receipt", PROPERTY_EXPENSES_DESCRIPTION, parentId
    );
    const rent = findOrCreate(workspaceId, "Rent", "income", "banknote", RENT_DESCRIPTION, null);
    updateCategorySigned(workspaceId, rent.id, true);

    const link = db.prepare(
      "INSERT OR IGNORE INTO property_categories (property_id, category_id, role) VALUES (?, ?, ?)"
    );
    link.run(propertyId, rent.id, "rent");
    link.run(propertyId, mortgage.id, "mortgage");
    link.run(propertyId, expenses.id, "expense");

    return getPropertyById(workspaceId, propertyId) as Property;
  })();
}

export function updateProperty(workspaceId: number, id: number, patch: PropertyPatch): Property | null {
  const sets: string[] = [];
  const params: unknown[] = [];
  if (patch.name !== undefined) {
    sets.push("name = ?");
    params.push(patch.name);
  }
  if (patch.purchaseDate !== undefined) {
    sets.push("purchase_date = ?");
    params.push(patch.purchaseDate);
  }
  if (patch.details !== undefined) {
    sets.push("details = ?");
    params.push(JSON.stringify(patch.details));
  }
  if (sets.length > 0) {
    getDb()
      .prepare(
        `UPDATE properties SET ${sets.join(", ")}, updated_at = datetime('now') WHERE workspace_id = ? AND id = ?`
      )
      .run(...params, workspaceId, id);
  }
  return getPropertyById(workspaceId, id);
}

type EntryRow = {
  id: number;
  propertyId: number;
  date: string;
  type: LedgerRole;
  amount: number;
  description: string | null;
};

const ENTRY_COLUMNS = "id, property_id AS propertyId, date, type, amount, description";

function getEntry(workspaceId: number, id: number): PropertyEntry | null {
  const row = getDb()
    .prepare(`SELECT ${ENTRY_COLUMNS} FROM property_entries WHERE workspace_id = ? AND id = ?`)
    .get(workspaceId, id) as EntryRow | undefined;
  return row ?? null;
}

/** Returns null when the property is not in this workspace. */
export function addPropertyEntry(
  workspaceId: number,
  propertyId: number,
  input: PropertyEntryInput
): PropertyEntry | null {
  if (!getPropertyById(workspaceId, propertyId)) return null;
  const result = getDb()
    .prepare(
      "INSERT INTO property_entries (workspace_id, property_id, date, type, amount, description) VALUES (?, ?, ?, ?, ?, ?)"
    )
    .run(workspaceId, propertyId, input.date, input.type, input.amount, input.description);
  return getEntry(workspaceId, Number(result.lastInsertRowid));
}

export function updatePropertyEntry(
  workspaceId: number,
  id: number,
  input: PropertyEntryInput
): PropertyEntry | null {
  const result = getDb()
    .prepare(
      `UPDATE property_entries SET date = ?, type = ?, amount = ?, description = ?, updated_at = datetime('now')
       WHERE workspace_id = ? AND id = ?`
    )
    .run(input.date, input.type, input.amount, input.description, workspaceId, id);
  return result.changes > 0 ? getEntry(workspaceId, id) : null;
}

export function deletePropertyEntry(workspaceId: number, id: number): boolean {
  const result = getDb()
    .prepare("DELETE FROM property_entries WHERE workspace_id = ? AND id = ?")
    .run(workspaceId, id);
  return result.changes > 0;
}

/**
 * Completed bank rows in the property's linked categories (expense or income,
 * signed charged_amount as is) plus its manual entries. Pending and transfer
 * rows are left out, like every summary.
 */
export function getPropertyLedgerRows(workspaceId: number, propertyId: number): LedgerRow[] {
  const db = getDb();
  const bank = db
    .prepare(
      `SELECT t.id, t.date, t.charged_amount AS amount, pc.role, t.description
       FROM transactions t
       JOIN property_categories pc ON pc.category_id = t.category_id
       JOIN properties p ON p.id = pc.property_id
       WHERE t.workspace_id = ? AND p.workspace_id = ? AND p.id = ?
         AND t.status = 'completed' AND t.kind IN ('expense', 'income')
       ORDER BY t.date, t.id`
    )
    .all(workspaceId, workspaceId, propertyId) as Omit<LedgerRow, "source">[];
  const manual = db
    .prepare(
      `SELECT id, date, amount, type AS role, description
       FROM property_entries
       WHERE workspace_id = ? AND property_id = ?
       ORDER BY date, id`
    )
    .all(workspaceId, propertyId) as Omit<LedgerRow, "source">[];
  return [
    ...bank.map((r) => ({ ...r, source: "bank" as const })),
    ...manual.map((r) => ({ ...r, source: "manual" as const })),
  ];
}
