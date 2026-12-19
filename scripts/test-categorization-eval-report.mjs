// Tests for the threshold sweep and variant comparison (`npm run eval:sweep`).
// All rows are synthetic; nothing here reads data/ or transactions/.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";

registerHooks({
  resolve(specifier, context, nextResolve) {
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

const { compareRuns, compareVariants, renderComparison } = await import(
  "../src/lib/categorization-eval/report.ts"
);

const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} not within ${eps} of ${b}`);

function row(over = {}) {
  return {
    rowId: 1,
    variant: "V0",
    repeat: 1,
    seed: 1,
    half: "tune",
    provider: "hapoalim_bank_account",
    naturalKind: "expense",
    categorySource: "user",
    normalizedDescription: "shop a",
    group: "Groceries",
    gold: "Groceries",
    predicted: "Groceries",
    confidence: 7,
    agreement: null,
    statedConfidence: null,
    correct: true,
    invalid: false,
    error: null,
    batchIndex: 0,
    truncated: false,
    resourceLimited: false,
    promptTokens: 1000,
    durationMs: 2000,
    ...over,
  };
}

/** `spec` is a list of [count, correct, confidence]; row ids start at `firstId`. */
function rowsFor(variant, half, spec, firstId = 1, over = {}) {
  const out = [];
  let id = firstId;
  for (const [count, correct, confidence] of spec) {
    for (let i = 0; i < count; i++) {
      out.push(
        row({
          rowId: id++,
          variant,
          half,
          correct,
          confidence,
          predicted: correct ? "Groceries" : "Restaurants",
          normalizedDescription: `shop ${id % 7}`,
          ...over,
        })
      );
    }
  }
  return out;
}

test("t* is chosen on tune only and the test half is evaluated at it", () => {
  // Tune: 2 wrong at c = 5, 8 right at c = 6. Cost is 2 for t <= 4, 0.2 at t = 5, 1 above.
  // Test: 3 wrong at c = 3, 7 right at c = 4. Test alone would pick t = 3 (cost 0.3).
  const rows = [
    ...rowsFor("V0", "tune", [[2, false, 5], [8, true, 6]], 1),
    ...rowsFor("V0", "test", [[3, false, 3], [7, true, 4]], 100),
  ];
  const c = compareVariants(rows, "V0");
  const v = c.variants.V0;
  assert.equal(v.tStar, 5);
  assert.equal(v.halves.tune.atTStar.t, 5);
  near(v.halves.tune.atTStar.weighted.cost, 0.2);
  assert.equal(v.halves.test.atTStar.t, 5);
  near(v.halves.test.atTStar.weighted.cost, 1);
  near(v.halves.test.atT4.weighted.cost, 1);
  assert.equal(v.halves.test.sweep.length, 7);
  near(v.halves.test.sweep.find((s) => s.t === 3).cost, 0.3);
});

test("wins requires both headlines lower, and a clear win passes", () => {
  // Baseline: 90 right and 10 wrong, all at c = 7. t* = 1, cost 1.0.
  // V1: lower cost (wrong rows flagged at c = 4) but higher Brier (right rows at c = 5).
  // V2: lower cost and lower Brier (right rows at c = 7).
  const make = (variant, right, wrong) => [
    ...rowsFor(variant, "tune", [[90, true, right], [10, false, wrong]], 1),
    ...rowsFor(variant, "test", [[90, true, right], [10, false, wrong]], 1000),
  ];
  const rows = [...make("V0", 7, 7), ...make("V1", 5, 4), ...make("V2", 7, 4)];
  const c = compareVariants(rows, "V0");
  const v1 = c.comparisons.find((x) => x.variant === "V1");
  const v2 = c.comparisons.find((x) => x.variant === "V2");
  assert.equal(v1.half, "test");
  assert.equal(v1.pairs, 100);
  assert.equal(v1.droppedPairs, 0);
  assert.ok(v1.variantKpis.cost < v1.baselineKpis.cost, "V1 cost is lower");
  assert.ok(v1.variantKpis.brier > v1.baselineKpis.brier, "V1 Brier is higher");
  assert.ok(v1.costDiff.high < 0, "V1 cost CI excludes 0");
  assert.equal(v1.headlinesDisagree, true);
  assert.equal(v1.wins, false);
  assert.equal(v2.wins, true);
  assert.equal(c.comparisons.some((x) => x.variant === "V0"), false);
  const md = renderComparison(c);
  assert.match(md, /cost decides/i);
  assert.match(md, /\| V2 \|.*\| yes \|/);
  // The cell must not claim cost decides the verdict: wins needs both headlines.
  assert.doesNotMatch(md, /yes \(cost decides\)/);
  assert.match(md, /\| V1 \|.*\| yes \(spec: cost decides; wins requires both, maintainer to rule at Gate 2\) \| no \|/);
});

test("bootstrap and McNemar work over gold rows: identical repeats leave them unchanged", () => {
  // Baseline: 90 right and 10 wrong at c = 7. V1: same, wrong rows at c = 4.
  const make = (variant, wrong, repeat) =>
    rowsFor(variant, "tune", [[90, true, 7], [10, false, wrong]], 1, { repeat, seed: repeat });
  const once = compareVariants([...make("V0", 7, 1), ...make("V1", 4, 1)], "V0").comparisons[0];
  const thrice = compareVariants(
    [1, 2, 3].flatMap((rep) => [...make("V0", 7, rep), ...make("V1", 4, rep)]),
    "V0"
  ).comparisons[0];
  assert.equal(thrice.pairs, 300);
  assert.equal(thrice.pairedRows, 100);
  assert.deepEqual(thrice.costDiff, once.costDiff);
  assert.deepEqual(thrice.mcnemar, once.mcnemar);
});

test("per-row McNemar uses majority correctness over common repeats, a tie counts as wrong", () => {
  // Row 1: variant right in 2 of 2 repeats, baseline right in 1 of 2 (tie, wrong) -> b = 1.
  // Row 2: variant right in 1 of 3, baseline right in 2 of 3 -> c = 1.
  const rows = [];
  const add = (variant, rowId, repeat, correct) =>
    rows.push(row({ variant, rowId, repeat, seed: repeat, correct, predicted: correct ? "Groceries" : "Restaurants" }));
  add("V0", 1, 1, true); add("V0", 1, 2, false);
  add("V1", 1, 1, true); add("V1", 1, 2, true);
  for (const [rep, v, b] of [[1, true, true], [2, false, true], [3, false, false]]) {
    add("V0", 2, rep, b);
    add("V1", 2, rep, v);
  }
  const cmp = compareVariants(rows, "V0").comparisons[0];
  assert.equal(cmp.pairedRows, 2);
  assert.equal(cmp.mcnemar.b, 1);
  assert.equal(cmp.mcnemar.c, 1);
});

test("rows missing a pair are dropped and counted", () => {
  const rows = [
    ...rowsFor("V0", "tune", [[10, true, 7]], 1),
    ...rowsFor("V1", "tune", [[8, true, 7]], 1),
  ];
  const c = compareVariants(rows, "V0");
  const cmp = c.comparisons[0];
  assert.equal(cmp.half, "tune");
  assert.equal(cmp.pairs, 8);
  assert.equal(cmp.droppedPairs, 2);
});

test("limited, truncated and superseded rows are excluded and counted", () => {
  const base = [
    ...rowsFor("V0", "tune", [[2, false, 5], [8, true, 6]], 1),
    ...rowsFor("V0", "test", [[3, false, 3], [7, true, 4]], 100),
  ];
  const noisy = [
    ...base,
    ...rowsFor("V0", "tune", [[4, false, 7]], 500, { resourceLimited: true }),
    ...rowsFor("V0", "test", [[2, false, 7]], 600, { truncated: true }),
    ...rowsFor("V0", "tune", [[3, false, 7]], 700, { superseded: true }),
  ];
  const clean = compareVariants(base, "V0");
  const c = compareVariants(noisy, "V0");
  assert.deepEqual(c.variants.V0.halves, clean.variants.V0.halves);
  assert.equal(c.variants.V0.tStar, clean.variants.V0.tStar);
  assert.deepEqual(c.variants.V0.excluded, { resourceLimited: 4, truncated: 2, superseded: 3 });
  assert.equal(c.variants.V0.rows, base.length + 9);
  assert.equal(c.variants.V0.decisionRows, base.length);
  const md = renderComparison(c);
  assert.match(md, /\| V0 \| 29 \| 20 \| 3 \| 4 \| 2 \|/);
});

test("lambda table has entries for 3, 10 and 30 with t* re-derived on tune", () => {
  // Tune: 1 wrong at c = 5, 3 wrong at c = 6, 9 right at c = 7 (n = 13).
  const rows = rowsFor("V0", "tune", [[1, false, 5], [3, false, 6], [9, true, 7]], 1);
  const c = compareVariants(rows, "V0");
  const table = c.variants.V0.lambdaTable;
  assert.deepEqual(table.map((e) => e.lambda), [3, 10, 30]);
  // t <= 4: 4 lambda / 13. t = 5: (1 + 3 lambda) / 13. t = 6: 4/13. t = 7: 1.
  // t* = 6 for lambda 3, 10 and 30.
  for (const e of table) assert.equal(e.tStar, 6);
  near(table[0].halves.tune.costAtTStar, 4 / 13);
  // t = 4: silent 4/13 times lambda.
  near(table[0].halves.tune.costAtT4, (4 / 13) * 3);
  near(table[2].halves.tune.costAtT4, (4 / 13) * 30);
  assert.match(renderComparison(c), /Lambda sensitivity/);
});

test("lambda changes t* when review is cheaper than errors only at high lambda", () => {
  // 1 wrong at c = 6, 4 right at c = 6, n = 5, all at c = 6 so only t < 6 or t >= 6 matter.
  // t < 6: silent 1/5 -> cost lambda / 5. t >= 6: review all -> cost 1.
  // lambda 3: 0.6 < 1 -> t* = 1. lambda 10: 2 > 1 -> t* = 6.
  const rows = rowsFor("V0", "tune", [[1, false, 6], [4, true, 6]], 1);
  const c = compareVariants(rows, "V0");
  const byLambda = Object.fromEntries(c.variants.V0.lambdaTable.map((e) => [e.lambda, e.tStar]));
  assert.deepEqual(byLambda, { 3: 1, 10: 6, 30: 6 });
});

test("a variant with no tune rows has no t* and never wins", () => {
  const rows = [
    ...rowsFor("V0", "tune", [[90, true, 7], [10, false, 7]], 1),
    ...rowsFor("V0", "test", [[90, true, 7], [10, false, 7]], 1000),
    ...rowsFor("V2", "test", [[90, true, 7], [10, false, 4]], 1000),
  ];
  const c = compareVariants(rows, "V0");
  assert.equal(c.variants.V2.tStar, null);
  assert.equal(c.variants.V2.halves.test.atTStar, null);
  assert.equal(c.variants.V2.halves.test.atT4.t, 4);
  const cmp = c.comparisons[0];
  assert.equal(cmp.wins, false);
  assert.match(renderComparison(c), /n\/a \(no tune rows\)/);
});

test("weights are category-balanced within each half and repeats are pooled", () => {
  // Tune: 5 Groceries rows all right, 5 Rent rows all wrong, plus 15 more Groceries right.
  // Balanced accuracy is 0.5; unweighted is 20/25.
  const rows = [];
  for (const repeat of [1, 2]) {
    rows.push(...rowsFor("V0", "tune", [[20, true, 7]], 1, { repeat, seed: repeat }));
    for (let i = 0; i < 5; i++) {
      rows.push(row({ rowId: 50 + i, repeat, seed: repeat, gold: "Rent", predicted: "Groceries", correct: false }));
    }
  }
  const c = compareVariants(rows, "V0");
  const h = c.variants.V0.halves.tune;
  assert.equal(h.rows, 50);
  assert.equal(h.repeats, 2);
  near(h.atT4.weighted.accuracy, 0.5);
  near(h.atT4.unweighted.accuracy, 0.8);
});

test("tokens and time per row count each batch once", () => {
  // One batch of 4 rows (1000 tokens, 2000 ms) and one batch of 2 rows (600 tokens, 1000 ms).
  const rows = [
    ...[1, 2, 3, 4].map((id) => row({ rowId: id, batchIndex: 0, promptTokens: 1000, durationMs: 2000 })),
    ...[5, 6].map((id) => row({ rowId: id, batchIndex: 1, promptTokens: 600, durationMs: 1000 })),
  ];
  const c = compareVariants(rows, "V0");
  near(c.variants.V0.halves.tune.promptTokensPerRow, 1600 / 6);
  near(c.variants.V0.halves.tune.wallMsPerRow, 3000 / 6);
});

test("splits by bank, kind and category source", () => {
  const rows = [
    ...rowsFor("V0", "tune", [[3, true, 7]], 1),
    ...rowsFor("V0", "tune", [[2, false, 7]], 10, {
      provider: "leumi_bank_account",
      naturalKind: "income",
      categorySource: "ai",
    }),
  ];
  const s = compareVariants(rows, "V0").variants.V0.halves.tune.splits;
  assert.deepEqual(Object.keys(s.provider).sort(), ["hapoalim_bank_account", "leumi_bank_account"]);
  assert.equal(s.provider.leumi_bank_account.rows, 2);
  near(s.kind.expense.unweighted.accuracy, 1);
  near(s.categorySource.ai.unweighted.accuracy, 0);
});

test("a missing baseline is an error", () => {
  assert.throws(() => compareVariants([row({ variant: "V1" })], "V0"), /baseline V0/);
});

// ---------- runs as variant@runId entries (ruling R18) ----------

const CFG = { numCtx: 8192, batchSize: 50, k: 0 };
const both = (variant, right, wrong, over = {}) => [
  ...rowsFor(variant, "tune", [[90, true, right], [10, false, wrong]], 1, over),
  ...rowsFor(variant, "test", [[90, true, right], [10, false, wrong]], 1000, over),
];

test("default baseline pairs each entry with V0 from its own run", () => {
  // run-a: a weak V0 (wrong rows at c = 7) and V1 that flags its wrong rows: V1 wins.
  // run-b: a strong V0 (same as run-a's V1) and V2 identical to it: V2 cannot win.
  const runs = [
    { runId: "run-a", rows: [...both("V0", 7, 7, { config: CFG }), ...both("V1", 7, 4, { config: CFG })] },
    { runId: "run-b", rows: [...both("V0", 7, 4, { config: CFG }), ...both("V2", 7, 4, { config: CFG })] },
  ];
  const c = compareRuns(runs, { baseline: "V0" });
  assert.equal(c.baselineMode, "per-run");
  assert.deepEqual(Object.keys(c.variants), ["V0@run-a", "V1@run-a", "V0@run-b", "V2@run-b"]);
  assert.deepEqual(
    c.comparisons.map((x) => [x.variant, x.baseline]),
    [["V1@run-a", "V0@run-a"], ["V2@run-b", "V0@run-b"]]
  );
  assert.equal(c.comparisons[0].wins, true);
  assert.equal(c.comparisons[1].wins, false);
  assert.equal(c.comparisons[1].costLower, false);
  assert.equal(c.variants["V1@run-a"].variantId, "V1");
  assert.equal(c.variants["V1@run-a"].runId, "run-a");
  assert.equal(c.variants["V1@run-a"].tStarSource, "own");
});

test("a run without the baseline gets a note, not a comparison against another run", () => {
  const runs = [
    { runId: "run-a", rows: both("V0", 7, 7) },
    { runId: "run-b", rows: both("V2", 7, 4) },
  ];
  const c = compareRuns(runs, { baseline: "V0" });
  const cmp = c.comparisons.find((x) => x.variant === "V2@run-b");
  assert.equal(cmp.wins, false);
  assert.equal(cmp.pairs, 0);
  assert.match(cmp.note, /no V0 in run run-b/);
});

test("per-run baseline with no run holding it is an error", () => {
  assert.throws(() => compareRuns([{ runId: "run-a", rows: both("V1", 7, 4) }], { baseline: "V0" }), /baseline V0/);
});

test("--tstar-from gives a test-only run the tune t* and lets it win", () => {
  const tuneOnly = (variant, right, wrong) => rowsFor(variant, "tune", [[90, true, right], [10, false, wrong]], 1);
  const testOnly = (variant, right, wrong) => rowsFor(variant, "test", [[90, true, right], [10, false, wrong]], 1000);
  const tuneRun = { runId: "run-tune", rows: [...tuneOnly("V0", 7, 7), ...tuneOnly("V1", 7, 4)] };
  const testRun = { runId: "run-test", rows: [...testOnly("V0", 7, 7), ...testOnly("V1", 7, 4)] };

  const without = compareRuns([testRun], { baseline: "V0" });
  assert.equal(without.variants["V1@run-test"].tStar, null);
  assert.equal(without.comparisons[0].wins, false);
  assert.match(without.comparisons[0].note, /cannot win/);

  const c = compareRuns([testRun], { baseline: "V0", tStarFrom: tuneRun });
  const tune = compareRuns([tuneRun], { baseline: "V0" });
  const v1 = c.variants["V1@run-test"];
  assert.equal(v1.tStar, tune.variants["V1@run-tune"].tStar);
  assert.equal(v1.tStarSource, "run-tune");
  assert.equal(c.variants["V0@run-test"].tStar, tune.variants["V0@run-tune"].tStar);
  assert.equal(c.variants["V0@run-test"].tStarSource, "run-tune");
  assert.equal(v1.halves.test.atTStar.t, v1.tStar);
  assert.deepEqual(
    v1.lambdaTable.map((e) => e.tStar),
    tune.variants["V1@run-tune"].lambdaTable.map((e) => e.tStar)
  );
  const cmp = c.comparisons[0];
  assert.equal(cmp.half, "test");
  assert.equal(cmp.wins, true);
  assert.equal(cmp.note, null);
  assert.equal(c.tStarFrom, "run-tune");
  assert.match(renderComparison(c), /from run-tune/);
});

test("own tune rows take precedence over --tstar-from", () => {
  const runA = { runId: "run-a", rows: [...both("V0", 7, 7), ...both("V1", 7, 4)] };
  const other = { runId: "run-x", rows: rowsFor("V1", "tune", [[1, false, 6], [4, true, 6]], 1) };
  const c = compareRuns([runA], { baseline: "V0", tStarFrom: other });
  assert.equal(c.variants["V1@run-a"].tStarSource, "own");
  assert.equal(c.variants["V1@run-a"].tStar, compareRuns([runA], { baseline: "V0" }).variants["V1@run-a"].tStar);
});

test("a global baseline compares the same variant across runs with different configs", () => {
  const small = { numCtx: 4096, batchSize: 25, k: 0 };
  const runs = [
    { runId: "run-a", rows: [...both("V0", 7, 7, { config: CFG }), ...both("V1", 7, 7, { config: CFG })] },
    { runId: "run-b", rows: [...both("V0", 7, 7, { config: small }), ...both("V1", 7, 4, { config: small })] },
  ];
  const c = compareRuns(runs, { baseline: "V1@run-a" });
  assert.equal(c.baselineMode, "global");
  assert.equal(c.baseline, "V1@run-a");
  const cmp = c.comparisons.find((x) => x.variant === "V1@run-b");
  assert.equal(cmp.baseline, "V1@run-a");
  assert.equal(cmp.pairs, 100);
  assert.equal(cmp.wins, true);
  assert.equal(c.comparisons.length, 3);
  assert.ok(c.comparisons.every((x) => x.baseline === "V1@run-a"));
  assert.deepEqual(c.variants["V1@run-b"].configs, [small]);
  const md = renderComparison(c);
  assert.match(md, /V1@run-b \(ctx 4096, batch 25, k 0\)/);
  assert.match(md, /V1@run-a \(ctx 8192, batch 50, k 0\)/);
  assert.throws(() => compareRuns(runs, { baseline: "V9@run-a" }), /V9@run-a/);
});

// ---------- CLI smoke test ----------

const repoRoot = process.cwd();
const CLI = path.join(repoRoot, "scripts", "eval-sweep.mjs");
const scratch = mkdtempSync(path.join(os.tmpdir(), "spent-eval-sweep-"));
test.after(() => rmSync(scratch, { recursive: true, force: true }));

function writeRun(out, id, rows) {
  const dir = path.join(out, "runs", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ runId: id }));
  writeFileSync(
    path.join(dir, "rows.jsonl"),
    rows.map((r) => JSON.stringify({ ...r, config: { numCtx: 8192, batchSize: 50, k: 0 }, attempt: 1, superseded: false })).join("\n") + "\n"
  );
  return dir;
}

function runSweep(args) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ["--conditions", "react-server", "--experimental-transform-types", CLI, ...args],
      { cwd: repoRoot, env: { ...process.env, SPENT_DATA_DIR: scratch }, timeout: 60_000 },
      (error, stdout, stderr) => resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr })
    );
  });
}

test("eval:sweep pools run folders as variant@runId entries and writes into the first", async () => {
  const out = path.join(scratch, "eval");
  const first = writeRun(out, "run-a", [...both("V0", 7, 7), ...both("V1", 7, 4)]);
  writeRun(out, "run-b", [...both("V0", 7, 4), ...both("V2", 7, 4)]);
  const result = await runSweep(["run-a", "run-b"]);
  assert.equal(result.code, 0, result.stderr);
  assert.ok(existsSync(path.join(first, "sweep.md")));
  const json = JSON.parse(readFileSync(path.join(first, "sweep.json"), "utf8"));
  assert.deepEqual(json.runs, ["run-a", "run-b"]);
  assert.deepEqual(Object.keys(json.variants), ["V0@run-a", "V1@run-a", "V0@run-b", "V2@run-b"]);
  assert.deepEqual(
    json.comparisons.map((x) => [x.variant, x.baseline, x.wins]),
    [["V1@run-a", "V0@run-a", true], ["V2@run-b", "V0@run-b", false]]
  );
  assert.match(readFileSync(path.join(first, "sweep.md"), "utf8"), /V1@run-a \(ctx 8192, batch 50, k 0\)/);
  assert.equal(existsSync(path.join(out, "runs", "run-b", "sweep.md")), false);

  const global = await runSweep(["run-a", "run-b", "--baseline", "V0@run-b"]);
  assert.equal(global.code, 0, global.stderr);
  const gjson = JSON.parse(readFileSync(path.join(first, "sweep.json"), "utf8"));
  assert.equal(gjson.baselineMode, "global");
  assert.ok(gjson.comparisons.every((x) => x.baseline === "V0@run-b"));
  assert.equal(gjson.comparisons.length, 3);

  const unknown = await runSweep(["run-a", "--baseline", "V9@run-a"]);
  assert.notEqual(unknown.code, 0);
  assert.match(unknown.stderr, /V9@run-a/);

  const missing = await runSweep(["no-such-run"]);
  assert.notEqual(missing.code, 0);
  assert.match(missing.stderr, /Run not found/);
});

test("eval:sweep --tstar-from evaluates a test-only run at the tune run's t*", async () => {
  const out = path.join(scratch, "eval-tstar");
  writeRun(out, "run-tune", [
    ...rowsFor("V0", "tune", [[90, true, 7], [10, false, 7]], 1),
    ...rowsFor("V1", "tune", [[90, true, 7], [10, false, 4]], 1),
  ]);
  const testDir = writeRun(out, "run-test", [
    ...rowsFor("V0", "test", [[90, true, 7], [10, false, 7]], 1000),
    ...rowsFor("V1", "test", [[90, true, 7], [10, false, 4]], 1000),
  ]);
  const plain = await runSweep(["run-test", "--out", out]);
  assert.equal(plain.code, 0, plain.stderr);
  assert.equal(JSON.parse(readFileSync(path.join(testDir, "sweep.json"), "utf8")).comparisons[0].wins, false);

  const result = await runSweep(["run-test", "--tstar-from", "run-tune", "--out", out]);
  assert.equal(result.code, 0, result.stderr);
  const json = JSON.parse(readFileSync(path.join(testDir, "sweep.json"), "utf8"));
  assert.equal(json.tStarFrom, "run-tune");
  assert.equal(json.variants["V1@run-test"].tStarSource, "run-tune");
  assert.equal(json.comparisons[0].half, "test");
  assert.equal(json.comparisons[0].wins, true);

  const bad = await runSweep(["run-test", "--tstar-from", "no-such-run", "--out", out]);
  assert.notEqual(bad.code, 0);
  assert.match(bad.stderr, /Run not found/);
});

test("report gives KPIs per source and a sampling-weighted card line", () => {
  // Bank: 4 rows right at confidence 7, two of them written before source and
  // weight existed (read as bank, weight 1). Card: one right (weight 1), one
  // wrong at confidence 7 (weight 3), one wrong at confidence 2 (weight 4).
  const bank = [
    ...rowsFor("V0", "tune", [[2, true, 7]], 1, { source: "bank", weight: 1 }),
    ...rowsFor("V0", "tune", [[2, true, 7]], 3),
  ];
  const card = [
    row({ rowId: 20, normalizedDescription: "card a", source: "card", weight: 1, provider: "max_bill" }),
    row({
      rowId: 21,
      normalizedDescription: "card b",
      source: "card",
      weight: 3,
      provider: "max_bill",
      predicted: "Restaurants",
      correct: false,
    }),
    row({
      rowId: 22,
      normalizedDescription: "card c",
      source: "card",
      weight: 4,
      provider: "max_bill",
      predicted: "Restaurants",
      correct: false,
      confidence: 2,
    }),
  ];
  const c = compareVariants([...bank, ...card], "V0");
  const h = c.variants.V0.halves.tune;
  assert.deepEqual(Object.keys(h.bySource).sort(), ["bank", "card"]);
  assert.equal(h.bySource.bank.atT4.rows, 4);
  assert.equal(h.bySource.card.atT4.rows, 3);
  near(h.bySource.bank.atT4.unweighted.accuracy, 1);
  near(h.bySource.card.atT4.unweighted.accuracy, 1 / 3);
  near(h.bySource.card.atT4.unweighted.silentErrorRate, 1 / 3);
  assert.equal(h.splits.source.card.rows, 3);
  // Sampling-weighted over card rows only: weights 1, 3, 4.
  assert.equal(h.cardMix.atT4.rows, 3);
  near(h.cardMix.atT4.accuracy, 1 / 8);
  near(h.cardMix.atT4.silentErrorRate, 3 / 8);
  const md = renderComparison(c);
  assert.match(md, /card mix \(sampling-weighted\)/);
  assert.match(md, /## KPIs by source/);
  assert.match(md, /source: card/);

  // Bank-only rows have no card line.
  const bankOnly = compareVariants(bank, "V0").variants.V0.halves.tune;
  assert.equal(bankOnly.cardMix, null);
  assert.deepEqual(Object.keys(bankOnly.bySource), ["bank"]);
});
