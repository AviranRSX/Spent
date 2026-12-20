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

// A temp data dir must be set before any src/server module is imported, so
// the test never opens a real database.
const tmpRoot = path.join(process.cwd(), ".tmp-tests");
mkdirSync(tmpRoot, { recursive: true });
const dataDir = mkdtempSync(path.join(tmpRoot, "spent-eval-replay-"));
process.env.SPENT_DATA_DIR = dataDir;

test.after(() => {
  globalThis._db?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const { getDb } = await import("../src/server/db/index.ts");
const { runReplay } = await import("../src/server/eval/replay.ts");
const { VARIANTS } = await import("../src/server/ai/prompt-variants.ts");
const { normalizeMerchant } = await import("../src/server/lib/merchant-normalization.ts");

const BANK = "hapoalim_bank_account";
const DB_PATH = path.join(dataDir, "spent.db");
const GLOBAL_4 = { global: 4, byClass: {}, m: Infinity };

// ---------- synthetic workspace ----------

let wsCounter = 0;
function seedWorkspace() {
  const db = getDb();
  wsCounter += 1;
  const name = `Replay ${wsCounter}`;
  const ws = Number(
    db.prepare("INSERT INTO workspaces (name, slug) VALUES (?, ?)").run(name, `replay-${wsCounter}`)
      .lastInsertRowid
  );
  const insertCat = db.prepare(
    `INSERT INTO categories (workspace_id, name, color, kind, description, parent_id)
     VALUES (?, ?, '#000000', ?, NULL, ?)`
  );
  const cat = (catName, kind, parentId = null) =>
    Number(insertCat.run(ws, catName, kind, parentId).lastInsertRowid);
  const food = cat("Food", "expense");
  const cats = {
    Groceries: cat("Groceries", "expense", food),
    Restaurants: cat("Restaurants", "expense", food),
    Utilities: cat("Utilities", "expense"),
    Salary: cat("Salary", "income"),
  };
  const syncRun = Number(
    db
      .prepare(
        `INSERT INTO sync_runs (workspace_id, provider, started_at, status, scrape_from_date)
         VALUES (?, ?, '2026-01-01', 'completed', '2026-01-01')`
      )
      .run(ws, BANK).lastInsertRowid
  );
  return { ws, cats, syncRun };
}

let hashCounter = 0;
/** A stored row with the user's category, as in a live database. */
function insertTxn(env, row) {
  hashCounter += 1;
  return Number(
    getDb()
      .prepare(
        `INSERT INTO transactions
           (workspace_id, account_number, date, processed_date, original_amount,
            original_currency, charged_amount, description, type, status,
            provider, sync_run_id, dedup_hash, kind, category_id, category_source,
            category_decided_at)
         VALUES (?, '000-000000/00', ?, ?, ?, 'ILS', ?, ?, 'normal', 'completed', ?, ?, ?, 'expense', ?, 'user',
                 '2026-01-01T00:00:00.000Z')`
      )
      .run(
        env.ws,
        row.date,
        row.date,
        row.amount ?? -10,
        row.amount ?? -10,
        row.description,
        BANK,
        env.syncRun,
        `replay-hash-${hashCounter}`,
        env.cats[row.category]
      ).lastInsertRowid
  );
}

/** Answers by description; records the descriptions of every call. */
function fakeProvider(answers, { fail = false } = {}) {
  const calls = [];
  return {
    calls,
    async categorize(transactions) {
      calls.push(transactions.map((t) => t.description));
      if (fail) throw new Error("synthetic provider failure");
      return transactions.map((t, index) => {
        const [categoryName, confidence] = answers[t.description];
        return { index, categoryName, confidence };
      });
    },
  };
}

function replay(env, provider, { gold = new Map(), excludeIds = [] } = {}) {
  return runReplay({
    dbPath: DB_PATH,
    workspaceId: env.ws,
    excludeIds,
    goldLabels: gold,
    variant: VARIANTS.V0,
    policy: GLOBAL_4,
    provider,
  });
}

const byId = (rows) => new Map(rows.map((r) => [r.rowId, r]));

// ---------- tests ----------

test("each batch only sees earlier rows", async () => {
  const env = seedWorkspace();
  const early = insertTxn(env, { date: "2026-02-10", description: "Synthetic bakery", category: "Groceries" });
  const late = insertTxn(env, { date: "2026-03-10", description: "Synthetic bakery", category: "Groceries" });
  // The source already knows the merchant; the replay must start without it.
  getDb()
    .prepare(
      `INSERT INTO merchant_categories (workspace_id, merchant_key, category_id, kind, source)
       VALUES (?, ?, ?, 'expense', 'user')`
    )
    .run(env.ws, normalizeMerchant("Synthetic bakery"), env.cats.Groceries);

  const provider = fakeProvider({ "Synthetic bakery": ["Groceries", 2] });
  const gold = new Map([[early, "Groceries"], [late, "Groceries"]]);
  const rows = byId(await replay(env, provider, { gold }));

  assert.equal(rows.get(early).route, "ai");
  assert.equal(rows.get(early).batch, `2026-02 ${BANK}`);
  assert.deepEqual(provider.calls, [["Synthetic bakery"]]);
  // The March row is decided by what the reviewed February row taught.
  assert.equal(rows.get(late).route, "memory");
  assert.equal(rows.get(late).gold, true);

  // The source database is never written.
  const memory = getDb()
    .prepare("SELECT COUNT(*) AS n FROM merchant_categories WHERE workspace_id = ?")
    .get(env.ws);
  assert.equal(memory.n, 1);
  const stored = getDb()
    .prepare("SELECT category_id AS categoryId, category_source AS source FROM transactions WHERE id = ?")
    .get(early);
  assert.deepEqual({ ...stored }, { categoryId: env.cats.Groceries, source: "user" });
});

test("a reviewed wrong AI answer teaches memory and the next month's row is a memory hit", async () => {
  const env = seedWorkspace();
  const first = insertTxn(env, { date: "2026-02-05", description: "Synthetic diner", category: "Restaurants" });
  const second = insertTxn(env, { date: "2026-03-05", description: "Synthetic diner", category: "Restaurants" });
  const provider = fakeProvider({ "Synthetic diner": ["Groceries", 3] });
  const gold = new Map([[first, "Restaurants"], [second, "Restaurants"]]);

  const rows = byId(await replay(env, provider, { gold }));

  const a = rows.get(first);
  assert.equal(a.route, "ai");
  assert.equal(a.predicted, "Groceries");
  assert.equal(a.confidence, 3);
  assert.equal(a.reviewed, true);
  assert.equal(a.finalCategory, "Restaurants");
  assert.equal(a.correct, true);

  const b = rows.get(second);
  assert.equal(b.route, "memory");
  assert.equal(b.reviewed, false);
  assert.equal(b.finalCategory, "Restaurants");
  assert.equal(b.correct, true);
  assert.equal(provider.calls.length, 1);
});

test("an unreviewed wrong answer propagates through the history vote", async () => {
  const env = seedWorkspace();
  const early = [];
  for (let day = 1; day <= 5; day += 1) {
    early.push(
      insertTxn(env, { date: `2026-02-0${day}`, description: "Synthetic kiosk", category: "Restaurants" })
    );
  }
  const sixth = insertTxn(env, { date: "2026-03-01", description: "Synthetic kiosk", category: "Restaurants" });
  const provider = fakeProvider({ "Synthetic kiosk": ["Groceries", 6] });
  const gold = new Map([...early, sixth].map((id) => [id, "Restaurants"]));

  const rows = byId(await replay(env, provider, { gold }));

  for (const id of early) {
    const row = rows.get(id);
    assert.equal(row.route, "ai");
    assert.equal(row.reviewed, false);
    assert.equal(row.correct, false);
    assert.equal(row.propagated, false);
  }
  const last = rows.get(sixth);
  assert.equal(last.route, "database");
  assert.equal(last.predicted, "Groceries");
  assert.equal(last.reviewed, false);
  assert.equal(last.correct, false);
  assert.equal(last.propagated, true);
});

test("a rule activates after the batch with its first match", async () => {
  const env = seedWorkspace();
  const before = insertTxn(env, { date: "2026-01-10", description: "Synthetic florist", category: "Groceries" });
  const firstMatch = insertTxn(env, {
    date: "2026-02-10",
    description: "Synthetic gym",
    amount: -120,
    category: "Utilities",
  });
  const later = insertTxn(env, {
    date: "2026-03-10",
    description: "Synthetic gym",
    amount: -120,
    category: "Utilities",
  });
  getDb()
    .prepare(
      `INSERT INTO categorization_rules (workspace_id, merchant_key, amount, category_id)
       VALUES (?, ?, -120, ?)`
    )
    .run(env.ws, normalizeMerchant("Synthetic gym"), env.cats.Utilities);
  // Confident and right: not reviewed, so memory learns nothing from it.
  const provider = fakeProvider({
    "Synthetic florist": ["Groceries", 6],
    "Synthetic gym": ["Utilities", 6],
  });
  const gold = new Map([[before, "Groceries"], [firstMatch, "Utilities"], [later, "Utilities"]]);

  const rows = byId(await replay(env, provider, { gold }));

  assert.equal(rows.get(before).route, "ai");
  assert.equal(rows.get(firstMatch).route, "ai");
  assert.equal(rows.get(later).route, "rule");
  assert.equal(rows.get(later).finalCategory, "Utilities");
  assert.equal(rows.get(later).correct, true);
});

test("excluded rows never enter the stream", async () => {
  const env = seedWorkspace();
  const excluded = [];
  for (let day = 1; day <= 5; day += 1) {
    excluded.push(
      insertTxn(env, { date: `2026-02-0${day}`, description: "Synthetic stall", category: "Groceries" })
    );
  }
  const kept = insertTxn(env, { date: "2026-03-01", description: "Synthetic stall", category: "Groceries" });
  const provider = fakeProvider({ "Synthetic stall": ["Restaurants", 6] });

  const result = await replay(env, provider, { gold: new Map([[kept, "Groceries"]]), excludeIds: excluded });

  assert.deepEqual(result.map((r) => r.rowId), [kept]);
  assert.deepEqual(provider.calls, [["Synthetic stall"]]);
  // Five excluded rows would have made a history vote; without them it is the AI.
  assert.equal(result[0].route, "ai");
  assert.equal(result[0].batch, `2026-03 ${BANK}`);
});

test("a provider error leaves rows reviewed", async () => {
  const env = seedWorkspace();
  const a = insertTxn(env, { date: "2026-02-01", description: "Synthetic pharmacy", category: "Groceries" });
  const b = insertTxn(env, { date: "2026-02-02", description: "Synthetic hardware", category: "Utilities" });
  const provider = fakeProvider({}, { fail: true });
  const gold = new Map([[a, "Groceries"]]);

  const rows = byId(await replay(env, provider, { gold }));

  for (const id of [a, b]) {
    const row = rows.get(id);
    assert.equal(row.route, "ai");
    assert.equal(row.predicted, null);
    assert.equal(row.confidence, null);
    assert.equal(row.reviewed, true);
  }
  // Reviewed rows take their true label: the gold label, or the stored category.
  assert.equal(rows.get(a).finalCategory, "Groceries");
  assert.equal(rows.get(a).correct, true);
  assert.equal(rows.get(b).finalCategory, "Utilities");
  assert.equal(rows.get(b).gold, false);
  assert.equal(rows.get(b).correct, null);
});
