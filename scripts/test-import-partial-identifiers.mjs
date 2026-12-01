import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

const srcRoot = path.join(process.cwd(), "src");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) {
      const target = path.join(srcRoot, specifier.slice(2));
      const withExt = path.extname(target) === "" ? `${target}.ts` : target;
      return nextResolve(pathToFileURL(withExt).href, context);
    }
    if (
      specifier.startsWith(".") &&
      path.extname(specifier) === "" &&
      context.parentURL?.includes("/src/")
    ) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
});

const tmpRoot = path.join(process.cwd(), ".tmp-tests");
mkdirSync(tmpRoot, { recursive: true });
const dataDir = mkdtempSync(path.join(tmpRoot, "spent-partial-ids-"));
process.env.SPENT_DATA_DIR = dataDir;

test.after(() => {
  globalThis._db?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const { getDb } = await import("../src/server/db/index.ts");
const { createWorkspace } = await import("../src/server/db/queries/workspaces.ts");
const { insertTransactions } = await import("../src/server/db/queries/transactions.ts");
const { createSyncRun } = await import("../src/server/db/queries/sync-runs.ts");
const { previewImportRows } = await import("../src/server/imports/import-transactions.ts");

const LEUMI = "leumi_bank_account";

// Invented values in the shape of a Leumi export row.
function row(overrides) {
  return {
    accountNumber: "111-222222/33",
    date: "2026-03-04",
    processedDate: "2026-03-04",
    originalAmount: -250,
    originalCurrency: "ILS",
    chargedAmount: -250,
    chargedCurrency: "ILS",
    description: "STANDING ORDER",
    type: "normal",
    status: "completed",
    identifier: "7123456",
    ...overrides,
  };
}

function importRows(workspaceId, rows, provider = LEUMI) {
  const runId = createSyncRun(workspaceId, provider, null, rows[0].date, null);
  return insertTransactions(workspaceId, rows, provider, null, runId);
}

function storedIdentifiers(workspaceId) {
  return getDb()
    .prepare("SELECT identifier FROM transactions WHERE workspace_id = ? ORDER BY id")
    .all(workspaceId)
    .map((r) => r.identifier);
}

test("a same-day row with a shortened reference is upgraded, not added again", () => {
  const ws = createWorkspace("Partial id upgrade");
  importRows(ws.id, [row({ identifier: "123456", memo: "today" })]);

  const later = [row()];
  assert.equal(previewImportRows(ws.id, later, LEUMI).duplicateCount, 1);
  assert.equal(importRows(ws.id, later).added, 0);
  assert.deepEqual(storedIdentifiers(ws.id), ["7123456"]);

  // Importing the later file again still finds it.
  assert.equal(previewImportRows(ws.id, later, LEUMI).duplicateCount, 1);
  assert.equal(importRows(ws.id, later).added, 0);
});

test("an older file with the shortened reference is a duplicate of the full row", () => {
  const ws = createWorkspace("Partial id older file");
  importRows(ws.id, [row()]);

  const older = [row({ identifier: "123456" })];
  assert.equal(previewImportRows(ws.id, older, LEUMI).duplicateCount, 1);
  assert.equal(importRows(ws.id, older).added, 0);
  assert.deepEqual(storedIdentifiers(ws.id), ["7123456"]);
});

test("references that do not end the same way stay separate rows", () => {
  const ws = createWorkspace("Partial id different");
  importRows(ws.id, [row({ identifier: "123456" })]);
  const other = [row({ identifier: "7123457" })];
  assert.equal(previewImportRows(ws.id, other, LEUMI).duplicateCount, 0);
  assert.equal(importRows(ws.id, other).added, 1);
});

test("a stored row matched exactly by another incoming row is not reused", () => {
  const ws = createWorkspace("Partial id claimed");
  importRows(ws.id, [row({ identifier: "123456" })]);
  // The file holds both the exact row and a distinct longer reference.
  const rows = [row({ identifier: "123456" }), row()];
  assert.equal(previewImportRows(ws.id, rows, LEUMI).duplicateCount, 1);
  assert.equal(importRows(ws.id, rows).added, 1);
});

test("other providers keep exact identifier matching", () => {
  const ws = createWorkspace("Partial id other provider");
  const provider = "hapoalim_bank_account";
  importRows(ws.id, [row({ identifier: "123456" })], provider);
  assert.equal(importRows(ws.id, [row()], provider).added, 1);
});
