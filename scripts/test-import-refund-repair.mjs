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
const dataDir = mkdtempSync(path.join(tmpRoot, "spent-refunds-"));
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

function row(overrides) {
  return {
    accountNumber: "1234",
    date: "2026-07-12",
    processedDate: "2026-07-12",
    originalAmount: -40,
    originalCurrency: "USD",
    chargedAmount: -144.2,
    chargedCurrency: "ILS",
    description: "EXAMPLE AIRLINE",
    type: "normal",
    status: "completed",
    ...overrides,
  };
}

function importRows(workspaceId, rows, provider = "isracard_bill") {
  const runId = createSyncRun(workspaceId, provider, null, rows[0].date, null);
  return insertTransactions(workspaceId, rows, provider, null, runId);
}

function storedAmounts(workspaceId) {
  return getDb()
    .prepare(
      `SELECT identifier, original_amount AS original, charged_amount AS charged
       FROM transactions WHERE workspace_id = ? ORDER BY identifier, id`
    )
    .all(workspaceId)
    .map((r) => [r.identifier, r.original, r.charged]);
}

test("re-importing a card file flips refunds stored with the old forced sign", () => {
  const ws = createWorkspace("Refund repair");
  // What the old parser stored: the purchase and both refunds all negative.
  importRows(ws.id, [
    row({ identifier: "p1", date: "2026-07-10", originalAmount: -100, chargedAmount: -360.5 }),
    row({ identifier: "r1" }),
    row({ identifier: "r2" }),
  ]);

  // The fixed parser yields positive refunds for the same file.
  const fixedRows = [
    row({ identifier: "p1", date: "2026-07-10", originalAmount: -100, chargedAmount: -360.5 }),
    row({ identifier: "r1", originalAmount: 40, chargedAmount: 144.2 }),
    row({ identifier: "r2", originalAmount: 40, chargedAmount: 144.2 }),
  ];

  const preview = previewImportRows(ws.id, fixedRows, "isracard_bill");
  assert.equal(preview.duplicateCount, 3, "refunds count as already imported");

  assert.equal(importRows(ws.id, fixedRows).added, 0);
  assert.deepEqual(storedAmounts(ws.id), [
    ["p1", -100, -360.5],
    ["r1", 40, 144.2],
    ["r2", 40, 144.2],
  ]);

  // A third import changes nothing.
  assert.equal(importRows(ws.id, fixedRows).added, 0);
  assert.equal(storedAmounts(ws.id).length, 3);
  assert.equal(previewImportRows(ws.id, fixedRows, "isracard_bill").duplicateCount, 3);
});

test("a same-day purchase and refund of one amount keep one row each", () => {
  const ws = createWorkspace("Refund repair no identifier");
  // CAL rows have no identifier, so the old purchase and refund share a hash.
  const base = { identifier: undefined, originalCurrency: "ILS", originalAmount: -60, chargedAmount: -60 };
  importRows(ws.id, [row(base), row(base)], "cal_bill");

  const fixedRows = [row(base), row({ ...base, originalAmount: 60, chargedAmount: 60 })];
  assert.equal(previewImportRows(ws.id, fixedRows, "cal_bill").duplicateCount, 2);
  const result = importRows(ws.id, fixedRows, "cal_bill");
  assert.equal(result.added, 0);
  assert.deepEqual(
    storedAmounts(ws.id).map(([, original, charged]) => [original, charged]).sort(),
    [
      [-60, -60],
      [60, 60],
    ],
  );
});

test("a refund that was never imported is added, not repaired", () => {
  const ws = createWorkspace("Refund new");
  importRows(ws.id, [row({ identifier: "other", originalAmount: -40, chargedAmount: -144.2, date: "2026-07-01" })]);
  const fixedRows = [row({ identifier: "r9", originalAmount: 40, chargedAmount: 144.2 })];
  assert.equal(previewImportRows(ws.id, fixedRows, "isracard_bill").duplicateCount, 0);
  assert.equal(importRows(ws.id, fixedRows).added, 1);
});

test("scraper providers are left alone", () => {
  const ws = createWorkspace("Refund scraper");
  importRows(ws.id, [row({ identifier: "s1" })], "isracard");
  const result = importRows(ws.id, [row({ identifier: "s1", originalAmount: 40, chargedAmount: 144.2 })], "isracard");
  assert.equal(result.added, 1);
});
