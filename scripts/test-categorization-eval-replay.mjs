import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import Database from "better-sqlite3";
import os from "node:os";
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
const replayModule = await import("../src/server/eval/replay.ts");
const { runReplay } = replayModule;
const { closeAndRemoveCopies } = await import("./eval/cli-support.mjs");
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
        row.category === null ? null : env.cats[row.category]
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
const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} not within ${eps} of ${b}`);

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

// ---------- review fixes (Task 16) ----------

test("a reviewed answer that differs from gold only by trip mapping is approved", async () => {
  const env = seedWorkspace();
  const db = getDb();
  const trips = Number(
    db
      .prepare(
        `INSERT INTO categories (workspace_id, name, color, kind, description, parent_id)
         VALUES (?, 'Synthetic trips group', '#000000', 'expense', NULL, NULL)`
      )
      .run(env.ws).lastInsertRowid
  );
  db.prepare(
    `INSERT INTO categories (workspace_id, name, color, kind, description, parent_id, trip_version_of)
     VALUES (?, 'Trip Restaurants', '#000000', 'expense', NULL, ?, ?)`
  ).run(env.ws, trips, env.cats.Restaurants);
  const id = insertTxn(env, { date: "2026-02-07", description: "Synthetic bistro", category: "Restaurants" });
  // Reviewed (confidence 3 <= 4); the gold label is the trip version on a row
  // that is not a trip member.
  const provider = fakeProvider({ "Synthetic bistro": ["Restaurants", 3] });

  const rows = byId(await replay(env, provider, { gold: new Map([[id, "Trip Restaurants"]]) }));

  const row = rows.get(id);
  assert.equal(row.reviewed, true);
  assert.equal(row.finalCategory, "Restaurants");
  assert.equal(row.labelApplied, true);
  assert.equal(row.correct, false);
  assert.equal(row.correctEveryday, true);
  assert.equal(row.goldLabel, "Trip Restaurants");
  assert.equal(row.goldScored, "Restaurants");
});

test("labelApplied is false when the true label cannot be applied, null when not reviewed", async () => {
  const env = seedWorkspace();
  const missing = insertTxn(env, { date: "2026-02-01", description: "Synthetic garage", category: "Utilities" });
  const crossKind = insertTxn(env, { date: "2026-02-02", description: "Synthetic cinema", category: "Restaurants" });
  const fixed = insertTxn(env, { date: "2026-02-03", description: "Synthetic grocer", category: "Groceries" });
  const kept = insertTxn(env, { date: "2026-02-04", description: "Synthetic cafe", category: "Restaurants" });
  const provider = fakeProvider({
    "Synthetic garage": ["Groceries", 2],
    "Synthetic cinema": ["Groceries", 2],
    "Synthetic grocer": ["Restaurants", 2],
    "Synthetic cafe": ["Restaurants", 7],
  });
  const gold = new Map([
    [missing, "No such category"],
    // An expense row cannot move into an unsigned income category.
    [crossKind, "Salary"],
    [fixed, "Groceries"],
    [kept, "Restaurants"],
  ]);

  const rows = byId(await replay(env, provider, { gold }));

  assert.equal(rows.get(missing).labelApplied, false);
  assert.equal(rows.get(missing).finalCategory, "Groceries");
  assert.equal(rows.get(crossKind).labelApplied, false);
  assert.equal(rows.get(fixed).labelApplied, true);
  assert.equal(rows.get(fixed).finalCategory, "Groceries");
  assert.equal(rows.get(kept).reviewed, false);
  assert.equal(rows.get(kept).labelApplied, null);
});

test("a copy that fails to open is still removed", async () => {
  const tmpParent = mkdtempSync(path.join(os.tmpdir(), "spent-replay-test-"));
  const bogus = path.join(dataDir, "not-a-database.db");
  writeFileSync(bogus, "this is not an SQLite file, only synthetic bytes ".repeat(200));
  try {
    await assert.rejects(
      runReplay({
        dbPath: bogus,
        workspaceId: 1,
        excludeIds: [],
        goldLabels: new Map(),
        variant: VARIANTS.V0,
        policy: GLOBAL_4,
        provider: fakeProvider({}),
        tmpDir: tmpParent,
      })
    );
    assert.deepEqual(readdirSync(tmpParent), []);
  } finally {
    rmSync(tmpParent, { recursive: true, force: true });
  }
});

test("a row left uncategorized is not sent to the AI again in later batches", async () => {
  const env = seedWorkspace();
  // Not gold and never filed in the source: a review has no label to apply.
  const unlabeled = insertTxn(env, { date: "2026-02-01", description: "Synthetic mystery", category: null });
  // Gold, but the label cannot be applied (no such category).
  const unapplied = insertTxn(env, { date: "2026-02-02", description: "Synthetic oddity", category: "Groceries" });
  const later = insertTxn(env, { date: "2026-03-01", description: "Synthetic grocer", category: "Groceries" });
  const provider = fakeProvider({
    "Synthetic mystery": ["No such category", 6],
    "Synthetic oddity": ["No such category", 6],
    "Synthetic grocer": ["Groceries", 6],
  });

  const rows = byId(await replay(env, provider, { gold: new Map([[unapplied, "No such category"]]) }));

  assert.deepEqual(provider.calls, [["Synthetic mystery", "Synthetic oddity"], ["Synthetic grocer"]]);
  // Their recorded state is kept: no answer, reviewed, nothing applied.
  for (const id of [unlabeled, unapplied]) {
    const row = rows.get(id);
    assert.equal(row.batch, `2026-02 ${BANK}`);
    assert.equal(row.predicted, null);
    assert.equal(row.finalCategory, null);
    assert.equal(row.reviewed, true);
  }
  assert.equal(rows.get(unlabeled).labelApplied, null);
  assert.equal(rows.get(unapplied).labelApplied, false);
  assert.equal(rows.get(later).route, "ai");
  assert.equal(rows.size, 3);
});

test("an abort mid-replay closes both connections and removes both copies", async () => {
  const env = seedWorkspace();
  insertTxn(env, { date: "2026-02-01", description: "Synthetic newsstand", category: "Groceries" });
  // As the CLI: an outer copy with an open connection, and the replay's own
  // copy made inside it.
  const outer = mkdtempSync(path.join(os.tmpdir(), "spent-eval-abort-test-"));
  const outerFile = path.join(outer, "spent.db");
  getDb().prepare("VACUUM INTO ?").run(outerFile);
  const testDb = globalThis._db;
  globalThis._db = new Database(outerFile);
  let resolveAbort;
  const aborted = new Promise((resolve) => {
    resolveAbort = resolve;
  });
  // A signal arrives while the AI call is in flight: the cleanup runs and the
  // process exits, so the replay's own finally never runs.
  const provider = {
    async categorize() {
      const inner = readdirSync(outer).filter((name) => name.startsWith("spent-replay-"));
      const ok = closeAndRemoveCopies({ abortReplay: replayModule.abortActiveReplay, copyDir: outer });
      resolveAbort({ inner, ok });
      return new Promise(() => {});
    },
  };
  try {
    void runReplay({
      dbPath: outerFile,
      workspaceId: env.ws,
      excludeIds: [],
      goldLabels: new Map(),
      variant: VARIANTS.V0,
      policy: GLOBAL_4,
      provider,
      tmpDir: outer,
    });
    const { inner, ok } = await aborted;
    assert.equal(inner.length, 1, "the replay copy lives inside the outer copy");
    assert.equal(ok, true);
    assert.equal(existsSync(outer), false, "both copies are deleted");
  } finally {
    globalThis._db = testDb;
    rmSync(outer, { recursive: true, force: true });
  }
});

// ---------- summary and view ----------

const { summarizeReplay, renderReplayView } = await import("../src/lib/categorization-eval/replay-report.ts");
const metrics = await import("../src/lib/categorization-eval/metrics.ts");

function replayRow(over = {}) {
  return {
    rowId: 1,
    batch: `2026-02 ${BANK}`,
    route: "ai",
    predicted: "Groceries",
    finalCategory: "Groceries",
    confidence: 6,
    reviewed: false,
    correct: true,
    correctEveryday: true,
    matchesTrueLabel: true,
    predictedCorrect: true,
    gold: true,
    goldLabel: "Groceries",
    goldScored: "Groceries",
    labelApplied: null,
    propagated: false,
    ...over,
  };
}

test("summarizeReplay gives route shares that sum to 1", () => {
  const rows = [
    replayRow({ rowId: 1, route: "rule" }),
    replayRow({ rowId: 2, route: "memory" }),
    replayRow({ rowId: 3, route: "memory", gold: false, correct: null, correctEveryday: null, predictedCorrect: null, goldLabel: null, goldScored: null }),
    replayRow({ rowId: 4, route: "database", predicted: "Restaurants", finalCategory: "Restaurants", correct: false, correctEveryday: false, matchesTrueLabel: false, predictedCorrect: false, propagated: true }),
    replayRow({ rowId: 5, route: "ai", batch: `2026-03 ${BANK}`, reviewed: true, confidence: 2, labelApplied: true }),
    replayRow({ rowId: 6, route: "ai", batch: `2026-03 ${BANK}` }),
  ];
  const s = summarizeReplay(rows, rows.map(() => 1), 10);

  const total = s.routes.reduce((a, r) => a + r.share, 0);
  assert.ok(Math.abs(total - 1) < 1e-12, `shares sum to ${total}`);
  assert.deepEqual(s.routes.map((r) => r.route), ["rule", "memory", "database", "ai"]);
  const memory = s.routes.find((r) => r.route === "memory");
  assert.equal(memory.rows, 2);
  assert.equal(memory.goldRows, 1);
  assert.equal(s.routes.find((r) => r.route === "database").accuracy, 0);
  assert.equal(s.propagated.rows, 1);
  assert.deepEqual(s.silentErrors, { rows: 1, gold: 1 });
  assert.deepEqual(
    s.reviewsByMonth.map((m) => [m.month, m.rows, m.reviewed]),
    [["2026-02", 4, 0], ["2026-03", 2, 1]]
  );
});

test("a replay cost with no history equals the AI-only cost for the same answers", () => {
  // [gold, predicted (null = no answer), confidence]
  const answers = [
    ["Groceries", "Groceries", 7],
    ["Groceries", "Restaurants", 6],
    ["Groceries", "Groceries", 3],
    ["Restaurants", "Restaurants", 5],
    ["Restaurants", "Groceries", 2],
    ["Restaurants", null, 1],
    ["Utilities", "Utilities", 4],
    ["Utilities", "Groceries", 7],
  ];
  const aiOnly = answers.map(([gold, predicted, confidence], i) => ({
    rowId: i + 1,
    variant: "V0",
    repeat: 1,
    seed: 1,
    half: "tune",
    provider: BANK,
    naturalKind: "expense",
    categorySource: "user",
    normalizedDescription: `synthetic ${i}`,
    group: gold,
    gold,
    goldScored: gold,
    predicted,
    predictedScored: predicted,
    confidence,
    agreement: null,
    statedConfidence: null,
    correct: predicted === gold,
    invalid: predicted === null,
    error: null,
    batchIndex: 0,
    truncated: false,
    resourceLimited: false,
    promptTokens: null,
    durationMs: 0,
  }));
  // The same answers in a replay where every row went to the AI and the
  // global t = 4 decided review; reviewed rows took their gold label.
  const replayRows = answers.map(([gold, predicted, confidence], i) => {
    const reviewed = predicted === null || confidence <= 4;
    const final = reviewed ? gold : predicted;
    return replayRow({
      rowId: i + 1,
      predicted,
      finalCategory: final,
      confidence: predicted === null ? null : confidence,
      reviewed,
      correct: final === gold,
      correctEveryday: final === gold,
      matchesTrueLabel: final === gold,
      predictedCorrect: predicted === gold,
      goldLabel: gold,
      goldScored: gold,
      labelApplied: reviewed ? true : null,
    });
  });
  const weights = metrics.balancedWeights(aiOnly);

  for (const lambda of [3, 10, 30]) {
    const v1 = metrics.summarize(aiOnly, { t: 4, lambda, weights });
    const s = summarizeReplay(replayRows, weights, lambda);
    near(s.cost, v1.cost);
    near(s.reviewRate, v1.reviewRate);
    near(s.silentErrorRate, v1.silentErrorRate);
  }
});

test("the read-only view escapes descriptions and loads nothing from the network", () => {
  const html = renderReplayView({
    title: "Synthetic replay",
    rows: [
      {
        ...replayRow({ rowId: 1 }),
        date: "2026-02-01",
        provider: BANK,
        description: `<script>alert("x")</script> & 'quote'`,
      },
    ],
  });
  assert.ok(!html.includes(`<script>alert`));
  assert.ok(html.includes("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;quote&#39;"));
  assert.ok(!/\b(src|href)\s*=\s*["']?https?:/i.test(html));
  assert.match(html, /Content-Security-Policy/);
});
