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
const dataDir = mkdtempSync(path.join(tmpRoot, "spent-memo-backfill-"));
process.env.SPENT_DATA_DIR = dataDir;

test.after(() => {
  globalThis._db?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const { getDb } = await import("../src/server/db/index.ts");
const { createWorkspace } = await import("../src/server/db/queries/workspaces.ts");
const { insertTransactions } = await import("../src/server/db/queries/transactions.ts");
const { createSyncRun } = await import("../src/server/db/queries/sync-runs.ts");


function leumiRow(overrides = {}) {
  return {
    accountNumber: "123-456789/01",
    date: "2026-07-03",
    processedDate: "2026-07-03",
    originalAmount: -1250,
    originalCurrency: "ILS",
    chargedAmount: -1250,
    chargedCurrency: "ILS",
    description: "הוראת קבע",
    type: "normal",
    status: "completed",
    identifier: "5550002",
    ...overrides,
  };
}

function importRows(workspaceId, rows) {
  const runId = createSyncRun(workspaceId, "leumi_bank_account", null, rows[0].date, null);
  return insertTransactions(workspaceId, rows, "leumi_bank_account", null, runId);
}

function stored(workspaceId) {
  return getDb()
    .prepare(
      `SELECT memo, category_id, kind, description, dedup_hash
       FROM transactions WHERE workspace_id = ?`
    )
    .all(workspaceId);
}

test("re-import fills an empty stored memo", () => {
  const workspaceId = createWorkspace("Memo fill").id;
  importRows(workspaceId, [leumiRow({ memo: undefined })]);
  const before = stored(workspaceId);
  assert.equal(before.length, 1);
  assert.equal(before[0].memo, null);

  importRows(workspaceId, [leumiRow({ memo: "פרט לדוגמה" })]);
  const after = stored(workspaceId);
  assert.equal(after.length, 1);
  assert.equal(after[0].memo, "פרט לדוגמה");
  for (const key of ["category_id", "kind", "description", "dedup_hash"]) {
    assert.equal(after[0][key], before[0][key], key);
  }
});

test("re-import never overwrites a memo", () => {
  const workspaceId = createWorkspace("Memo keep").id;
  importRows(workspaceId, [leumiRow({ memo: "א" })]);
  importRows(workspaceId, [leumiRow({ memo: "ב" })]);
  const rows = stored(workspaceId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].memo, "א");
});
