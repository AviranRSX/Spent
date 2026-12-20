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
const dataDir = mkdtempSync(path.join(tmpRoot, "spent-eval-runner-"));
process.env.SPENT_DATA_DIR = dataDir;

test.after(() => {
  globalThis._db?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const { getDb } = await import("../src/server/db/index.ts");
const { deleteCategory, getAllCategories } = await import("../src/server/db/queries/categories.ts");
const { loadGoldSet } = await import("../src/server/eval/gold-set.ts");
const { runVariant } = await import("../src/server/eval/runner.ts");
const { loadTripVersions, scoringLabel, tripVersionIdsByName } = await import("../src/server/eval/trip-versions.ts");
const { buildCategorizationPrompt, SYSTEM_PROMPT } = await import("../src/server/ai/prompts.ts");
const { VARIANTS, combineVariants } = await import("../src/server/ai/prompt-variants.ts");

const HAPOALIM = "hapoalim_bank_account";
const LEUMI = "leumi_bank_account";
const CONFIG = { numCtx: 8192, batchSize: 50, k: 5 };
const NO_GUARD = { check: () => [] };

// ---------- synthetic workspace ----------

function seedWorkspace(name) {
  const db = getDb();
  const ws = Number(
    db.prepare("INSERT INTO workspaces (name, slug) VALUES (?, ?)").run(name, name.toLowerCase())
      .lastInsertRowid
  );
  const insertCat = db.prepare(
    `INSERT INTO categories (workspace_id, name, color, kind, description, parent_id, signed)
     VALUES (?, ?, '#000000', ?, ?, ?, ?)`
  );
  const cat = (catName, kind, description = null, parentId = null, signed = 0) =>
    Number(insertCat.run(ws, catName, kind, description, parentId, signed).lastInsertRowid);
  const food = cat("Food", "expense", "Food group");
  const cats = {
    Food: food,
    Groceries: cat("Groceries", "expense", "Supermarkets", food),
    Restaurants: cat("Restaurants", "expense", null, food),
    Utilities: cat("Utilities", "expense", "Power and water"),
    Salary: cat("Salary", "income", "Monthly pay"),
    "Rent Income": cat("Rent Income", "income", "Rent received", null, 1),
    Interest: cat("Interest", "income", null),
  };
  const syncRun = Number(
    db
      .prepare(
        `INSERT INTO sync_runs (workspace_id, provider, started_at, status, scrape_from_date)
         VALUES (?, 'hapoalim_bank_account', '2026-01-01', 'completed', '2026-01-01')`
      )
      .run(ws).lastInsertRowid
  );
  return { ws, cats, syncRun };
}

let hashCounter = 0;
function insertTxn(env, row) {
  const db = getDb();
  hashCounter += 1;
  return Number(
    db
      .prepare(
        `INSERT INTO transactions
           (workspace_id, account_number, date, processed_date, original_amount,
            original_currency, charged_amount, description, memo, type, status,
            provider, sync_run_id, dedup_hash, kind, category_id, category_source)
         VALUES (?, '000-000000/00', ?, ?, ?, ?, ?, ?, ?, 'normal', ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        env.ws,
        row.date ?? "2026-03-10",
        row.date ?? "2026-03-10",
        row.amount,
        row.currency ?? "ILS",
        row.amount,
        row.description,
        row.memo ?? null,
        row.status ?? "completed",
        row.provider ?? HAPOALIM,
        env.syncRun,
        `eval-runner-hash-${hashCounter}`,
        row.kind ?? (row.amount > 0 ? "income" : "expense"),
        row.category === undefined ? null : env.cats[row.category],
        row.source ?? "user"
      ).lastInsertRowid
  );
}

function goldRow(overrides) {
  return {
    id: 1,
    provider: HAPOALIM,
    date: "2026-03-10",
    description: "Synthetic shop",
    memo: null,
    chargedAmount: -10,
    currency: "ILS",
    naturalKind: "expense",
    gold: "Groceries",
    goldCategoryId: 0,
    categorySource: "user",
    normalizedDescription: "synthetic shop",
    details: null,
    ...overrides,
  };
}

function expenseRows(count, startId = 1, gold = "Groceries") {
  return Array.from({ length: count }, (_, i) =>
    goldRow({
      id: startId + i,
      description: `Shop number ${String.fromCharCode(65 + i)}${startId + i}`,
      normalizedDescription: `shop number ${String.fromCharCode(97 + i)}${startId + i}`,
      gold,
    })
  );
}

function allTune(rows) {
  return new Map(rows.map((r) => [r.id, "tune"]));
}

/** Records every call. `answer(call)` returns mappings or throws. */
function stubProvider(answer, usage = { promptTokens: 100, outputTokens: 10, durationMs: 5 }) {
  const calls = [];
  return {
    calls,
    async categorize(transactions, categories, options) {
      const call = { transactions, categories, options, n: calls.length };
      calls.push(call);
      options?.onPrompt?.({ systemPrompt: "sys", userPrompt: "user" });
      const result = await answer(call);
      options?.onUsage?.(usage);
      return result;
    },
  };
}

// Answers every row with the category whose name matches the gold looked up by description.
function goldAnswers(rowsByDescription, confidence = 6) {
  return (call) =>
    call.transactions.map((t, index) => ({
      index,
      categoryName: rowsByDescription.get(t.description).gold,
      confidence,
    }));
}

function byDescription(rows) {
  return new Map(rows.map((r) => [r.description, r]));
}

function baseOpts(env, provider, rows, overrides = {}) {
  return {
    provider,
    variant: VARIANTS.V0,
    rows,
    half: allTune(rows),
    halves: ["tune"],
    workspaceId: env.ws,
    repeat: 0,
    seed: 3,
    config: CONFIG,
    examplePool: [],
    guard: NO_GUARD,
    ...overrides,
  };
}

// ---------- loader ----------

test("loader applies the gold query", () => {
  const env = seedWorkspace("LoaderWs");
  const other = seedWorkspace("OtherWs");
  const ok1 = insertTxn(env, { description: "Corner  Market 12", amount: -40, category: "Groceries", source: "ai" });
  const ok2 = insertTxn(env, { description: "Employer pay", amount: 9000, category: "Salary", provider: LEUMI, memo: "march", currency: "₪" });
  const onUntil = insertTxn(env, { description: "Water bill", amount: -80, category: "Utilities", date: "2026-11-29" });
  insertTxn(env, { description: "To savings", amount: -500, category: "Utilities", kind: "transfer" });
  insertTxn(env, { description: "Pending shop", amount: -20, category: "Groceries", status: "pending" });
  insertTxn(env, { description: "Late shop", amount: -20, category: "Groceries", date: "2026-11-30" });
  insertTxn(env, { description: "Card shop", amount: -20, category: "Groceries", provider: "max_bill" });
  insertTxn(env, { description: "Uncategorized shop", amount: -20 });
  const excluded = insertTxn(env, { description: "Excluded shop", amount: -20, category: "Groceries" });
  insertTxn(env, { description: "VISA payment", amount: -700, category: "Utilities" });
  insertTxn(other, { description: "Other workspace shop", amount: -20, category: "Groceries" });

  const { rows, excludedNaturalTransfer } = loadGoldSet({
    workspaceId: env.ws,
    until: "2026-11-29",
    providers: [HAPOALIM, LEUMI],
    excludeIds: [excluded],
    leumiInfo: new Map([[ok2, "extra info"]]),
  });

  assert.deepEqual(
    rows.map((r) => r.id),
    [ok1, ok2, onUntil]
  );
  assert.equal(excludedNaturalTransfer, 1);
  const [r1, r2] = rows;
  assert.equal(r1.gold, "Groceries");
  assert.equal(r1.goldCategoryId, env.cats.Groceries);
  assert.equal(r1.categorySource, "ai");
  assert.equal(r1.naturalKind, "expense");
  assert.equal(r1.normalizedDescription, "corner market");
  assert.equal(r1.details, null);
  assert.equal(r1.chargedAmount, -40);
  assert.equal(r2.categorySource, "user");
  assert.equal(r2.naturalKind, "income");
  assert.equal(r2.provider, LEUMI);
  assert.equal(r2.memo, "march");
  assert.equal(r2.currency, "₪");
  assert.equal(r2.details, "extra info");
  assert.equal(r2.date, "2026-03-10");

  const none = loadGoldSet({ workspaceId: env.ws, until: "2026-11-29", providers: [], excludeIds: [] });
  assert.deepEqual(none, { rows: [], excludedNaturalTransfer: 0 });
});

test("loadGoldSet loads an explicit id list with weights", () => {
  const env = seedWorkspace("IdListWs");
  const other = seedWorkspace("IdListOtherWs");
  const bank1 = insertTxn(env, { description: "Bank shop one", amount: -30, category: "Groceries" });
  insertTxn(env, { description: "Bank shop two", amount: -31, category: "Groceries", provider: LEUMI });
  const card1 = insertTxn(env, { description: "Card shop one", amount: -12, category: "Groceries", provider: "max_bill" });
  insertTxn(env, { description: "Card shop two", amount: -13, category: "Restaurants", provider: "max_bill" });
  // After `until` and a refund: an explicit id list skips the date filter.
  const card3 = insertTxn(env, { description: "Card shop three", amount: 14, kind: "expense", category: "Restaurants", provider: "cal_bill", date: "2026-12-15" });
  const pendingCard = insertTxn(env, { description: "Card pending", amount: -15, category: "Groceries", provider: "max_bill", status: "pending" });
  const uncategorizedCard = insertTxn(env, { description: "Card uncategorized", amount: -16, provider: "max_bill" });
  const otherCard = insertTxn(other, { description: "Other card shop", amount: -17, category: "Groceries", provider: "max_bill" });

  const meta = new Map([
    [card1, { weight: 2.5, stratum: "s1" }],
    [card3, { weight: 8, stratum: "s2" }],
  ]);
  const { rows } = loadGoldSet({
    workspaceId: env.ws,
    until: "2026-11-29",
    providers: [HAPOALIM],
    excludeIds: [],
    ids: [card1, card3, pendingCard, uncategorizedCard, otherCard],
    meta,
  });
  assert.deepEqual(
    rows.map((r) => r.id),
    [card1, card3]
  );
  assert.ok(rows.every((r) => r.source === "card"));
  assert.deepEqual(
    rows.map((r) => [r.weight, r.stratum]),
    [
      [2.5, "s1"],
      [8, "s2"],
    ]
  );

  const excluded = loadGoldSet({ workspaceId: env.ws, until: "2026-11-29", providers: [], excludeIds: [card1], ids: [card1, card3], meta });
  assert.deepEqual(excluded.rows.map((r) => r.id), [card3]);
  assert.deepEqual(loadGoldSet({ workspaceId: env.ws, until: "2026-11-29", providers: [HAPOALIM], excludeIds: [], ids: [] }).rows, []);

  const bank = loadGoldSet({ workspaceId: env.ws, until: "2026-11-29", providers: [HAPOALIM, LEUMI], excludeIds: [] });
  assert.equal(bank.rows.length, 2);
  assert.ok(bank.rows.some((r) => r.id === bank1));
  assert.ok(bank.rows.every((r) => r.source === "bank" && r.weight === 1 && r.stratum === null));
});

// ---------- runner ----------

test("baseline categories match production", async () => {
  const env = seedWorkspace("BaselineWs");
  const rows = [
    ...expenseRows(3),
    goldRow({ id: 10, description: "Pay", normalizedDescription: "pay", chargedAmount: 5000, naturalKind: "income", gold: "Salary" }),
  ];
  const provider = stubProvider(goldAnswers(byDescription(rows)));
  const results = await runVariant(baseOpts(env, provider, rows));

  assert.equal(provider.calls.length, 2);
  const [expenseCall, incomeCall] = provider.calls;
  const expected = (kind) =>
    getAllCategories(env.ws, kind).map((c) => ({ name: c.name, description: c.description }));
  assert.deepEqual(expenseCall.categories, expected("expense"));
  assert.deepEqual(incomeCall.categories, expected("income"));
  assert.equal(expenseCall.transactions.length, 3);
  assert.equal(incomeCall.transactions[0].description, "Pay");

  for (const call of provider.calls) {
    assert.deepEqual(call.options.pastCorrections, []);
    assert.deepEqual(call.options.matchingHistory, []);
    assert.equal(call.options.sampling.numCtx, 8192);
    assert.equal(call.options.sampling.temperature, undefined);
    assert.deepEqual(call.options.variant.render, VARIANTS.V0.render);
    assert.equal(call.options.variant.confidenceRubric, "baseline");
  }
  const txn = expenseCall.transactions[0];
  assert.equal(txn.amount, -10);
  assert.equal(txn.signedAmount, -10);
  assert.equal(txn.currency, "ILS");
  assert.deepEqual(txn.source, { kind: "bank", institution: "Hapoalim" });
  assert.equal(txn.date, "2026-03-10");

  assert.equal(results.length, 4);
  for (const r of results) {
    assert.equal(r.correct, true);
    assert.equal(r.invalid, false);
    assert.equal(r.confidence, 6);
    assert.equal(r.variant, "V0");
    assert.equal(r.seed, 3);
    assert.equal(r.half, "tune");
    assert.equal(r.agreement, null);
    assert.equal(r.statedConfidence, null);
    assert.equal(r.promptTokens, 100);
    assert.equal(r.truncated, false);
    assert.equal(r.resourceLimited, false);
  }
  // Fewer than 5 rows per category in the half: pooled as rare.
  assert.equal(results[0].group, "rare");
  const income = results.find((r) => r.rowId === 10);
  assert.equal(income.naturalKind, "income");
  assert.equal(income.batchIndex, 1);
});

test("V4 overrides append to category descriptions without writing the DB", async () => {
  const env = seedWorkspace("OverrideWs");
  const rows = expenseRows(1);
  const provider = stubProvider(goldAnswers(byDescription(rows)));
  const variant = { ...combineVariants(["V4"]), categoryDescriptionOverrides: { Groceries: "Also bakeries.", Restaurants: "Cafes too." } };
  await runVariant(baseOpts(env, provider, rows, { variant }));
  const sent = new Map(provider.calls[0].categories.map((c) => [c.name, c.description]));
  assert.equal(sent.get("Groceries"), "Supermarkets Also bakeries.");
  assert.equal(sent.get("Restaurants"), "Cafes too.");
  assert.equal(sent.get("Utilities"), "Power and water");
  const stored = getAllCategories(env.ws, "expense").find((c) => c.name === "Groceries");
  assert.equal(stored.description, "Supermarkets");
});

test("crossKindSigned adds signed leaves", async () => {
  const env = seedWorkspace("SignedWs");
  const rows = [goldRow({ id: 1, description: "Standing order", normalizedDescription: "standing order", gold: "Rent Income" })];
  const answer = () => [{ index: 0, categoryName: "Rent Income", confidence: 5 }];

  const base = stubProvider(answer);
  const baseResults = await runVariant(baseOpts(env, base, rows));
  assert.ok(!base.calls[0].categories.some((c) => c.name === "Rent Income"));
  assert.equal(baseResults[0].invalid, true);
  assert.equal(baseResults[0].correct, false);

  const v8 = stubProvider(answer);
  const v8Results = await runVariant(baseOpts(env, v8, rows, { variant: VARIANTS.V8 }));
  const names = v8.calls[0].categories.map((c) => c.name);
  assert.ok(names.includes("Rent Income"));
  assert.ok(!names.includes("Salary"));
  assert.ok(!names.includes("Interest"));
  assert.deepEqual(
    v8.calls[0].categories.find((c) => c.name === "Rent Income"),
    { name: "Rent Income", description: "Rent received" }
  );
  assert.equal(v8Results[0].invalid, false);
  assert.equal(v8Results[0].correct, true);
});

test("bad answers are invalid, not shifted", async () => {
  const env = seedWorkspace("BadAnswersWs");
  const rows = expenseRows(5);
  const golds = byDescription(rows);
  let sent = [];
  const provider = stubProvider((call) => {
    sent = call.transactions.map((t) => golds.get(t.description));
    return [
      { index: 0, categoryName: sent[0].gold, confidence: 6 },
      { index: 0, categoryName: "Restaurants", confidence: 7 },
      { index: 2, categoryName: sent[2].gold, confidence: 5 },
      { index: 3, categoryName: "Made Up", confidence: 7 },
      { index: 4, categoryName: sent[4].gold, confidence: 9 },
      { index: 9, categoryName: "Groceries", confidence: 7 },
      { index: -1, categoryName: "Groceries", confidence: 7 },
    ];
  });
  const results = await runVariant(baseOpts(env, provider, rows));
  const byId = new Map(results.map((r) => [r.rowId, r]));
  const at = (i) => byId.get(sent[i].id);

  assert.equal(at(0).invalid, false);
  assert.equal(at(0).correct, true);
  assert.equal(at(0).confidence, 6);
  assert.equal(at(0).predicted, "Groceries");

  assert.equal(at(1).invalid, true);
  assert.equal(at(1).correct, false);
  assert.equal(at(1).confidence, 1);
  assert.equal(at(1).predicted, null);

  assert.equal(at(2).invalid, false);
  assert.equal(at(2).correct, true);
  assert.equal(at(2).confidence, 5);

  assert.equal(at(3).invalid, true);
  assert.equal(at(3).correct, false);
  assert.equal(at(3).confidence, 1);
  assert.equal(at(3).predicted, "Made Up");

  // Out-of-range confidence on a known category: valid, confidence 1.
  assert.equal(at(4).invalid, false);
  assert.equal(at(4).correct, true);
  assert.equal(at(4).confidence, 1);
});

test("a throwing batch does not stop the run", async () => {
  const env = seedWorkspace("ThrowWs");
  const rows = expenseRows(4);
  const golds = byDescription(rows);
  const provider = stubProvider((call) => {
    if (call.n === 0) throw new Error("Ollama request failed: 500");
    return goldAnswers(golds)(call);
  });
  const results = await runVariant(baseOpts(env, provider, rows, { config: { ...CONFIG, batchSize: 2 } }));
  assert.equal(provider.calls.length, 2);
  assert.equal(results.length, 4);
  const first = results.filter((r) => r.batchIndex === 0);
  const second = results.filter((r) => r.batchIndex === 1);
  assert.equal(first.length, 2);
  assert.equal(second.length, 2);
  for (const r of first) {
    assert.equal(r.invalid, true);
    assert.equal(r.correct, false);
    assert.equal(r.confidence, 1);
    assert.equal(r.predicted, null);
    assert.equal(r.error, "Ollama request failed: 500");
    assert.equal(r.promptTokens, null);
  }
  for (const r of second) {
    assert.equal(r.invalid, false);
    assert.equal(r.correct, true);
    assert.equal(r.error, null);
  }
});

test("same seed, same batches", async () => {
  const env = seedWorkspace("SeedWs");
  const rows = expenseRows(12);
  const golds = byDescription(rows);
  const order = async (seed, variant = VARIANTS.V0, input = rows) => {
    const provider = stubProvider(goldAnswers(golds));
    await runVariant(baseOpts(env, provider, input, { seed, variant, config: { ...CONFIG, batchSize: 5 } }));
    return provider.calls.map((c) => c.transactions.map((t) => t.description));
  };
  const a = await order(3);
  const b = await order(3);
  assert.deepEqual(a, b);
  assert.deepEqual(await order(3, VARIANTS.V2), a, "variants see the same batches");
  assert.deepEqual(await order(3, VARIANTS.V0, [...rows].reverse()), a, "input order does not matter");
  assert.notDeepEqual(await order(4), a);
  assert.deepEqual(a.map((batch) => batch.length), [5, 5, 2]);
});

test("halves filter skips rows outside the requested halves", async () => {
  const env = seedWorkspace("HalvesWs");
  const rows = expenseRows(4);
  const half = new Map(rows.map((r, i) => [r.id, i < 2 ? "tune" : "test"]));
  const provider = stubProvider(goldAnswers(byDescription(rows)));
  const results = await runVariant(baseOpts(env, provider, rows, { half, halves: ["test"] }));
  assert.deepEqual(results.map((r) => r.rowId).sort(), [3, 4]);
  assert.ok(results.every((r) => r.half === "test"));
  assert.equal(provider.calls[0].transactions.length, 2);
});

test("truncation and resource limits are flagged per batch", async () => {
  const env = seedWorkspace("FlagsWs");
  const rows = expenseRows(2);
  const provider = stubProvider(goldAnswers(byDescription(rows)));
  let checks = 0;
  const guard = { check: () => (++checks === 1 ? ["vram"] : []) };
  const results = await runVariant(
    baseOpts(env, provider, rows, { guard, config: { ...CONFIG, numCtx: 100, batchSize: 1 } })
  );
  assert.equal(checks, 2);
  assert.ok(results.every((r) => r.truncated));
  assert.deepEqual(
    results.map((r) => r.resourceLimited),
    [true, false]
  );
});

test("truncation counts output tokens: prompt plus output at num_ctx is truncated", async () => {
  const env = seedWorkspace("OutputTokensWs");
  const rows = expenseRows(1);
  const run = async (numCtx, usage) =>
    (await runVariant(baseOpts(env, stubProvider(goldAnswers(byDescription(rows)), usage), rows, {
      config: { ...CONFIG, numCtx },
    })))[0];
  const usage = { promptTokens: 100, outputTokens: 10, durationMs: 5 };
  // 100 prompt tokens fit in 105, but 100 + 10 does not.
  const over = await run(105, usage);
  assert.equal(over.truncated, true);
  assert.equal(over.outputTokens, 10);
  assert.equal((await run(110, usage)).truncated, true);
  assert.equal((await run(111, usage)).truncated, false);
  // A missing output count is 0.
  assert.equal((await run(101, { promptTokens: 100, outputTokens: null, durationMs: 5 })).truncated, false);
  assert.equal((await run(100, { promptTokens: 100, outputTokens: null, durationMs: 5 })).truncated, true);
});

test("onPrompt gets the batch index", async () => {
  const env = seedWorkspace("PromptWs");
  const rows = expenseRows(3);
  const seen = [];
  const provider = stubProvider(goldAnswers(byDescription(rows)));
  await runVariant(
    baseOpts(env, provider, rows, {
      config: { ...CONFIG, batchSize: 2 },
      onPrompt: (p) => seen.push(p.batchIndex),
    })
  );
  assert.deepEqual(seen, [0, 1]);
});

test("examples never come from the test half or the same description", async () => {
  const env = seedWorkspace("ExamplesWs");
  const pool = [
    ...Array.from({ length: 6 }, (_, i) =>
      goldRow({ id: 100 + i, description: `Bakery branch tune ${i}`, normalizedDescription: `bakery branch tune ${i}`, gold: "Groceries" })
    ),
    ...Array.from({ length: 6 }, (_, i) =>
      goldRow({ id: 200 + i, description: `Bakery branch test ${i}`, normalizedDescription: `bakery branch test ${i}`, gold: "Groceries" })
    ),
    goldRow({ id: 300, description: "Bakery branch same", normalizedDescription: "bakery branch same", gold: "Groceries" }),
    goldRow({ id: 301, description: "Bakery branch same", normalizedDescription: "bakery branch same", gold: "Groceries" }),
  ];
  const half = new Map(pool.map((r) => [r.id, r.id >= 200 && r.id < 300 ? "test" : "tune"]));
  const targets = pool.filter((r) => half.get(r.id) === "test" || r.id === 300);
  const provider = stubProvider(goldAnswers(byDescription(pool)));
  const results = await runVariant(
    baseOpts(env, provider, targets, { variant: VARIANTS.V5, half, halves: ["tune", "test"], examplePool: pool })
  );
  assert.equal(results.length, 7);

  let checked = 0;
  for (const call of provider.calls) {
    const examples = call.options.variant.examplesByIndex;
    assert.ok(examples instanceof Map);
    call.transactions.forEach((t, index) => {
      const target = pool.find((r) => r.description === t.description);
      const list = examples.get(index) ?? [];
      assert.equal(list.length, 5);
      for (const example of list) {
        assert.ok(!/^\d+: /.test(example.line), "no batch index in example lines");
        assert.ok(!example.line.includes("test"), "never from the test half");
        assert.ok(!example.line.includes(`"${target.description}"`), "never the same description");
        assert.equal(example.categoryName, "Groceries");
        checked += 1;
      }
    });
  }
  assert.equal(checked, 35);
});

test("V6 samples k times and aggregates by agreement", async () => {
  const env = seedWorkspace("SamplesWs");
  const rows = expenseRows(2);
  const golds = byDescription(rows);
  const provider = stubProvider((call) => {
    if (call.n === 1) throw new Error("timeout");
    return call.transactions.map((t, index) => ({
      index,
      // Row A: gold every time; row B: gold only in the first sample, then a wrong name.
      categoryName: t.description.startsWith("Shop number A") || call.n === 0 ? golds.get(t.description).gold : "Utilities",
      confidence: 6,
    }));
  });
  const variant = { ...combineVariants(["V6"]), samples: { k: 4, temperature: 0.7 } };
  const results = await runVariant(baseOpts(env, provider, rows, { variant, seed: 10 }));
  assert.equal(provider.calls.length, 4);
  // seed * 1000 + s: repeat seeds 10 and 11 never share a sample seed.
  assert.deepEqual(provider.calls.map((c) => c.options.sampling.seed), [10000, 10001, 10002, 10003]);
  assert.ok(provider.calls.every((c) => c.options.sampling.temperature === 0.7));
  assert.ok(provider.calls.every((c) => c.options.sampling.numCtx === 8192));

  const a = results.find((r) => r.rowId === 1);
  const b = results.find((r) => r.rowId === 2);
  // Sample 1 threw: counts as an invalid answer in k = 4.
  assert.equal(a.predicted, "Groceries");
  assert.equal(a.agreement, 0.75);
  assert.equal(a.confidence, 5);
  assert.equal(a.statedConfidence, 6);
  assert.equal(a.correct, true);
  assert.equal(a.invalid, false);
  assert.equal(a.error, null);
  assert.ok(a.durationMs >= 15);
  assert.equal(b.predicted, "Utilities");
  assert.equal(b.agreement, 0.5);
  assert.equal(b.correct, false);

  const failing = stubProvider(() => {
    throw new Error("Ollama request failed: 500");
  });
  const failed = await runVariant(baseOpts(env, failing, rows, { variant }));
  assert.ok(failed.every((r) => r.invalid && r.error === "Ollama request failed: 500" && r.confidence === 1));
});

// ---------- trip versions ----------

function addCategory(env, name, kind, parentId = null, signed = 0) {
  const id = Number(
    getDb()
      .prepare(
        `INSERT INTO categories (workspace_id, name, color, kind, description, parent_id, signed)
         VALUES (?, ?, '#000000', ?, NULL, ?, ?)`
      )
      .run(env.ws, name, kind, parentId, signed).lastInsertRowid
  );
  env.cats[name] = id;
  return id;
}

function seedTripWorkspace(name) {
  const env = seedWorkspace(name);
  const trips = addCategory(env, "Trips & Travel", "expense");
  const tripRestaurants = addCategory(env, "Trip Restaurants", "expense", trips, 1);
  const tripGroceries = addCategory(env, "Trip Groceries", "expense", trips);
  // Not a trip version: "Planning" is not an expense category.
  addCategory(env, "Trip Planning", "expense", trips);
  linkTripVersion(tripRestaurants, env.cats.Restaurants);
  linkTripVersion(tripGroceries, env.cats.Groceries);
  return env;
}

/** Sets `trip_version_of`, as migration 030 or the settings link would. */
function linkTripVersion(tripId, everydayId) {
  getDb().prepare("UPDATE categories SET trip_version_of = ? WHERE id = ?").run(everydayId, tripId);
}

/** Rows shaped like `loadTripVersions` reads them, for the name rule. */
function tripRuleRows(ws) {
  return getDb()
    .prepare(
      `SELECT c.id, c.name, c.kind, c.parent_id AS parentId,
              EXISTS (SELECT 1 FROM categories ch WHERE ch.parent_id = c.id) AS hasChildren
         FROM categories c WHERE c.workspace_id = ? AND c.kind = 'expense'`
    )
    .all(ws);
}

/** Renders the real prompt, as the providers do, and reports it through onPrompt. */
function renderingProvider(answer) {
  const prompts = [];
  return {
    prompts,
    async categorize(transactions, categories, options) {
      const userPrompt = buildCategorizationPrompt(transactions, categories, false, [], [], options.variant);
      prompts.push(`${SYSTEM_PROMPT}\n${userPrompt}`);
      options?.onPrompt?.({ systemPrompt: SYSTEM_PROMPT, userPrompt });
      return answer(transactions);
    },
  };
}

test("loadTripVersions reads trip_version_of, per workspace", () => {
  const env = seedTripWorkspace("TripVersionsWs");
  const trips = env.cats["Trips & Travel"];
  // Everyday category at the top level (no parent, no children).
  linkTripVersion(addCategory(env, "Trip Utilities", "expense", trips), env.cats.Utilities);
  // Named like a trip version but not linked: an ordinary category.
  addCategory(env, "Trip Interest Free", "expense", trips);
  const other = seedWorkspace("TripVersionsOtherWs");
  const otherTrips = addCategory(other, "Trips & Travel", "expense");
  linkTripVersion(addCategory(other, "Trip Restaurants", "expense", otherTrips), other.cats.Restaurants);

  const versions = loadTripVersions(env.ws);
  assert.deepEqual(
    [...versions.entries()].sort(),
    [
      ["Trip Groceries", "Groceries"],
      ["Trip Restaurants", "Restaurants"],
      ["Trip Utilities", "Utilities"],
    ]
  );
  assert.deepEqual([...loadTripVersions(other.ws).entries()], [["Trip Restaurants", "Restaurants"]]);
  assert.equal(loadTripVersions(seedWorkspace("NoTripsWs").ws).size, 0);

  // Deleting the everyday category unlinks its trip version, which is then ordinary.
  assert.equal(deleteCategory(env.ws, env.cats.Utilities).ok, true);
  assert.ok(!loadTripVersions(env.ws).has("Trip Utilities"));

  assert.equal(scoringLabel("Trip Restaurants", versions), "Restaurants");
  assert.equal(scoringLabel("Restaurants", versions), "Restaurants");
  assert.equal(scoringLabel("Trip Planning", versions), "Trip Planning");
});

test("loadTripVersions ignores a stale link, as the pipeline's index does", () => {
  const env = seedTripWorkspace("TripStaleLinkWs");
  const trips = env.cats["Trips & Travel"];
  // The everyday end got children after it was linked.
  const tripUtilities = addCategory(env, "Trip Utilities", "expense", trips);
  linkTripVersion(tripUtilities, env.cats.Utilities);
  addCategory(env, "Synthetic Water", "expense", env.cats.Utilities);
  // The trip version end got children after it was linked.
  linkTripVersion(env.cats["Trip Planning"], env.cats.Food);
  const tripBars = addCategory(env, "Trip Bars", "expense", trips);
  const bars = addCategory(env, "Bars", "expense");
  linkTripVersion(tripBars, bars);
  addCategory(env, "Synthetic Bar Child", "expense", tripBars);

  assert.deepEqual(
    [...loadTripVersions(env.ws).entries()].sort(),
    [
      ["Trip Groceries", "Groceries"],
      ["Trip Restaurants", "Restaurants"],
    ]
  );
  // An override still wins.
  assert.equal(loadTripVersions(env.ws, new Map([[tripUtilities, env.cats.Groceries]])).get("Trip Utilities"), "Groceries");
});

test("tripVersionIdsByName links Trip <X> leaves by name (fallback without the column)", () => {
  const env = seedTripWorkspace("TripNameRuleWs");
  const trips = env.cats["Trips & Travel"];
  // Everyday category at the top level (no parent, no children): still matches.
  const tripUtilities = addCategory(env, "Trip Utilities", "expense", trips);
  // A Trip leaf with no parent is not a trip version.
  addCategory(env, "Trip Lonely", "expense");
  addCategory(env, "Lonely", "expense");
  // <X> has children: not an everyday leaf.
  addCategory(env, "Trip Food", "expense", trips);
  // <X> is itself a trip version.
  addCategory(env, "Trip Trip Groceries", "expense", trips);

  const byName = tripVersionIdsByName(tripRuleRows(env.ws));
  assert.deepEqual(
    [...byName.entries()].sort((a, b) => a[0] - b[0]),
    [
      [env.cats["Trip Restaurants"], env.cats.Restaurants],
      [env.cats["Trip Groceries"], env.cats.Groceries],
      [tripUtilities, env.cats.Utilities],
    ].sort((a, b) => a[0] - b[0])
  );
});

test("loadTripVersions overrides link a trip leaf the name rule misses", () => {
  const env = seedTripWorkspace("TripOverrideWs");
  const trips = env.cats["Trips & Travel"];
  const cafes = addCategory(env, "Coffee & Cafes", "expense");
  const tripCafes = addCategory(env, "Trip Cafes", "expense", trips);
  const other = seedWorkspace("TripOverrideOtherWs");
  const otherCat = addCategory(other, "Elsewhere", "expense");

  assert.ok(!loadTripVersions(env.ws).has("Trip Cafes"));
  const overrides = new Map([
    [tripCafes, cafes],
    // An override wins over the name rule.
    [env.cats["Trip Groceries"], env.cats.Restaurants],
    // Ids outside the workspace are ignored.
    [tripCafes + 100000, cafes],
    [env.cats["Trip Planning"], otherCat],
  ]);
  const versions = loadTripVersions(env.ws, overrides);
  assert.deepEqual(
    [...versions.entries()].sort(),
    [
      ["Trip Cafes", "Coffee & Cafes"],
      ["Trip Groceries", "Restaurants"],
      ["Trip Restaurants", "Restaurants"],
    ]
  );
});

test("trip versions are not sent to the AI", async () => {
  const env = seedTripWorkspace("TripHiddenWs");
  const rows = [
    ...expenseRows(2),
    goldRow({ id: 10, description: "Pay", normalizedDescription: "pay", chargedAmount: 5000, naturalKind: "income", gold: "Salary" }),
  ];
  const answer = (transactions) => transactions.map((_, index) => ({ index, categoryName: "Groceries", confidence: 6 }));

  for (const variant of [VARIANTS.V0, VARIANTS.V8]) {
    const provider = renderingProvider(answer);
    const observed = [];
    await runVariant(baseOpts(env, provider, rows, { variant, onPrompt: (p) => observed.push(p) }));
    assert.equal(provider.prompts.length, 2);
    const [expensePrompt, incomePrompt] = provider.prompts;
    assert.match(expensePrompt, /Restaurants/);
    assert.match(expensePrompt, /Groceries/);
    assert.match(expensePrompt, /Trip Planning/, "a Trip leaf with no everyday category stays");
    assert.doesNotMatch(expensePrompt, /Trip Restaurants/);
    assert.doesNotMatch(expensePrompt, /Trip Groceries/);
    // V8 adds the other kind's signed leaves; "Trip Restaurants" is signed but still hidden.
    assert.doesNotMatch(incomePrompt, /Trip Restaurants/);
    assert.ok(observed.every((p) => !p.userPrompt.includes("Trip Restaurants")));
  }

  // Trip versions passed in (with overrides) replace the name rule.
  const cafes = addCategory(env, "Coffee & Cafes", "expense");
  const tripCafes = addCategory(env, "Trip Cafes", "expense", env.cats["Trips & Travel"]);
  const provider = renderingProvider(answer);
  await runVariant(
    baseOpts(env, provider, rows.slice(0, 1), { tripVersions: loadTripVersions(env.ws, new Map([[tripCafes, cafes]])) })
  );
  assert.match(provider.prompts[0], /Coffee & Cafes/);
  assert.doesNotMatch(provider.prompts[0], /Trip Cafes/);
});

/** Renders the prompt as the real providers do, with the options they get. */
function promptRecorder(answer) {
  const calls = [];
  return {
    calls,
    async categorize(transactions, categories, options) {
      const userPrompt = buildCategorizationPrompt(
        transactions,
        categories,
        false,
        options?.pastCorrections ?? [],
        options?.matchingHistory ?? [],
        options?.variant
      );
      calls.push({ categories, systemPrompt: SYSTEM_PROMPT, userPrompt });
      return answer(transactions);
    },
  };
}

test("the pipeline and the runner send the same category list for V1+V4+V8", async () => {
  const { categorizeWorkspaceTransactions } = await import("../src/server/sync/categorization.ts");
  const env = seedTripWorkspace("VariantParityWs");
  // A signed expense leaf, offered to income rows under V8.
  addCategory(env, "Shared Costs", "expense", env.cats.Food, 1);
  const variant = combineVariants(["V1", "V4", "V8"]);
  variant.categoryDescriptionOverrides = {
    Groceries: "Synthetic grocery convention.",
    Restaurants: "Synthetic restaurant convention.",
    "Rent Income": "Synthetic rent convention.",
    "Shared Costs": "Synthetic shared convention.",
    Salary: "Synthetic salary convention.",
  };
  insertTxn(env, { description: "Parity shop", amount: -10 });
  insertTxn(env, { description: "Parity pay", amount: 900 });
  const answer = (transactions) => transactions.map((_, index) => ({ index, categoryName: "Groceries", confidence: 6 }));

  const pipeline = promptRecorder(answer);
  await categorizeWorkspaceTransactions(env.ws, "VariantParityWs", undefined, undefined, {
    aiProvider: pipeline,
    promptVariant: variant,
  });
  const runner = promptRecorder(answer);
  const rows = [
    goldRow({ id: 1, description: "Parity shop", normalizedDescription: "parity shop" }),
    goldRow({ id: 2, description: "Parity pay", normalizedDescription: "parity pay", chargedAmount: 900, naturalKind: "income", gold: "Salary" }),
  ];
  await runVariant(baseOpts(env, runner, rows, { variant }));

  assert.equal(pipeline.calls.length, 2);
  assert.equal(runner.calls.length, 2);
  const header = (prompt) => prompt.split("\nTransactions:\n")[0];
  for (const [i, kind] of ["expense", "income"].entries()) {
    const p = pipeline.calls[i];
    const r = runner.calls[i];
    assert.deepEqual(p.categories, r.categories, `${kind} categories`);
    assert.equal(p.systemPrompt, r.systemPrompt, `${kind} system prompt`);
    assert.equal(header(p.userPrompt), header(r.userPrompt), `${kind} category block`);
  }
  // The lists are not trivially equal: overrides, V8 leaves, no trip versions.
  const [expense, income] = pipeline.calls.map((c) => header(c.userPrompt));
  assert.match(expense, /- Groceries - Supermarkets Synthetic grocery convention\./);
  assert.match(expense, /- Restaurants - Synthetic restaurant convention\./);
  assert.match(expense, /- Rent Income - Rent received Synthetic rent convention\./);
  assert.doesNotMatch(expense, /Trip Restaurants|Trip Groceries/);
  assert.match(income, /- Salary - Monthly pay Synthetic salary convention\./);
  assert.match(income, /- Shared Costs - Synthetic shared convention\./);
  assert.doesNotMatch(income, /Trip Restaurants/);
});

test("a gold trip version scores as its everyday category", async () => {
  const env = seedTripWorkspace("TripScoreWs");
  // No trip exists in this workspace, so none of these rows is a trip member:
  // a manual trip-version label still scores as its everyday category.
  const rows = [
    goldRow({ id: 1, description: "Diner abroad", normalizedDescription: "diner abroad", gold: "Trip Restaurants", goldCategoryId: env.cats["Trip Restaurants"] }),
    goldRow({ id: 2, description: "Diner at home", normalizedDescription: "diner at home", gold: "Trip Restaurants", date: "2026-05-02" }),
    goldRow({ id: 3, description: "Market abroad", normalizedDescription: "market abroad", gold: "Trip Groceries" }),
    goldRow({ id: 4, description: "Plain diner", normalizedDescription: "plain diner", gold: "Restaurants" }),
    goldRow({ id: 5, description: "Planning shop", normalizedDescription: "planning shop", gold: "Trip Planning" }),
  ];
  const predictions = new Map([
    ["Diner abroad", "Restaurants"],
    ["Diner at home", "Restaurants"],
    ["Market abroad", "Restaurants"],
    ["Plain diner", "Restaurants"],
    ["Planning shop", "Trip Planning"],
  ]);
  const provider = stubProvider((call) =>
    call.transactions.map((t, index) => ({ index, categoryName: predictions.get(t.description), confidence: 6 }))
  );
  const results = await runVariant(baseOpts(env, provider, rows));
  const byId = new Map(results.map((r) => [r.rowId, r]));

  for (const id of [1, 2]) {
    const r = byId.get(id);
    assert.equal(r.correct, true);
    assert.equal(r.invalid, false);
    assert.equal(r.gold, "Trip Restaurants", "the stored label is kept");
    assert.equal(r.goldScored, "Restaurants");
  }
  assert.equal(byId.get(3).correct, false);
  assert.equal(byId.get(3).goldScored, "Groceries");
  assert.equal(byId.get(4).correct, true);
  assert.equal(byId.get(4).goldScored, "Restaurants");
  // A Trip leaf with no everyday category is an ordinary category.
  assert.equal(byId.get(5).correct, true);
  assert.equal(byId.get(5).goldScored, "Trip Planning");
});

test("rare pooling groups trip versions with their everyday category", async () => {
  const env = seedTripWorkspace("TripGroupWs");
  const rows = [
    ...expenseRows(3, 1, "Restaurants"),
    ...expenseRows(2, 10, "Trip Restaurants"),
  ];
  const provider = stubProvider((call) =>
    call.transactions.map((_, index) => ({ index, categoryName: "Restaurants", confidence: 6 }))
  );
  const results = await runVariant(baseOpts(env, provider, rows));
  assert.equal(results.length, 5);
  assert.ok(results.every((r) => r.group === "Restaurants" && r.correct));
});
