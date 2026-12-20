import assert from "node:assert/strict";
import path from "node:path";
import { registerHooks } from "node:module";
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

const m = await import("../src/lib/categorization-eval/metrics.ts");

const near = (a, b, eps = 1e-9) =>
  assert.ok(Math.abs(a - b) <= eps, `${a} not within ${eps} of ${b}`);

let nextId = 1;
function row(over = {}) {
  return {
    rowId: nextId++,
    variant: "V0",
    repeat: 0,
    seed: 1,
    half: "test",
    provider: "ollama",
    naturalKind: "expense",
    categorySource: "user",
    normalizedDescription: "shop a",
    group: "Food",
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
    promptTokens: null,
    durationMs: 1,
    ...over,
  };
}

test("groupOf pools categories below the threshold", () => {
  const counts = new Map([["A", 6], ["B", 4]]);
  assert.equal(m.groupOf("A", counts), "A");
  assert.equal(m.groupOf("B", counts), "rare");
  assert.equal(m.groupOf("Z", counts), "rare");
  assert.equal(m.groupOf("B", counts, 4), "B");
});

test("brierP maps confidence to a probability", () => {
  near(m.brierP(1), 0.0714285714, 1e-4);
  assert.equal(m.brierP(4), 0.5);
  near(m.brierP(7), 0.9285714285, 1e-4);
});

test("balancedWeights gives each group equal mass", () => {
  const w1 = m.balancedWeights(["A", "A", "A", "B"].map((gold) => ({ gold })), 1);
  [1 / 6, 1 / 6, 1 / 6, 1 / 2].forEach((x, i) => near(w1[i], x));

  const golds = ["A", "A", "A", "A", "A", "A", "B", "C", "C"].map((gold) => ({ gold }));
  const w2 = m.balancedWeights(golds, 5);
  assert.equal(w2.length, 9);
  for (let i = 0; i < 6; i++) near(w2[i], 1 / 12);
  for (let i = 6; i < 9; i++) near(w2[i], 1 / 6);
  near(w2.reduce((a, b) => a + b, 0), 1);
  assert.deepEqual(m.balancedWeights([]), []);
});

test("balancedWeights groups by the scored gold label when present", () => {
  // Two trip-version rows score as Restaurants: 5 rows, not rare.
  const rows = [
    ...["Restaurants", "Restaurants", "Restaurants"].map((gold) => ({ gold, goldScored: gold })),
    { gold: "Trip Restaurants", goldScored: "Restaurants" },
    { gold: "Trip Restaurants", goldScored: "Restaurants" },
    { gold: "Groceries" },
  ];
  const w = m.balancedWeights(rows, 5);
  for (let i = 0; i < 5; i++) near(w[i], 1 / 10);
  near(w[5], 1 / 2);
});

test("rowCost", () => {
  assert.equal(m.rowCost(row({ confidence: 4, correct: true }), 4, 10), 1);
  assert.equal(m.rowCost(row({ confidence: 5, correct: false }), 4, 10), 10);
  assert.equal(m.rowCost(row({ confidence: 7, correct: true }), 4, 10), 0);
  assert.equal(
    m.rowCost(row({ confidence: 7, correct: true, invalid: true }), 4, 10),
    1,
  );
});

function tenRows() {
  return Array.from({ length: 10 }, (_, i) =>
    i === 0
      ? row({ confidence: 4, correct: true })
      : i === 1
        ? row({ confidence: 6, correct: false })
        : row({ confidence: 7, correct: true }),
  );
}

test("summarize cost example", () => {
  const rows = tenRows();
  const weights = rows.map(() => 0.1);
  const s = m.summarize(rows, { t: 4, lambda: 10, weights });
  near(s.cost, 1.1);
  near(s.reviewRate, 0.1);
  near(s.silentErrorRate, 0.1);
  near(s.accuracy, 0.9);
  near(s.invalidRate, 0);
  assert.equal(s.reliability.length, 7);
  assert.equal(s.reliability[6].n, 8);
  assert.equal(s.reliability[0].n, 0);
  assert.ok(Number.isNaN(s.reliability[0].accuracy));
});

test("summarize handles invalid rows and mismatched weights", () => {
  const rows = [row({ confidence: 7, correct: true, invalid: true }), row()];
  const s = m.summarize(rows, { t: 4, lambda: 10, weights: [1, 1] });
  near(s.invalidRate, 0.5);
  near(s.accuracy, 0.5);
  near(s.reviewRate, 0.5);
  assert.throws(() => m.summarize(rows, { t: 4, lambda: 10, weights: [1] }));
  assert.throws(() => m.sweepThreshold(rows, [1], 10));
});

test("summarize brier uses p(c) against correctness", () => {
  const rows = [row({ confidence: 7, correct: true }), row({ confidence: 1, correct: true })];
  const s = m.summarize(rows, { t: 4, lambda: 10, weights: [1, 1] });
  const p7 = 13 / 14;
  const p1 = 1 / 14;
  near(s.brier, ((1 - p7) ** 2 + (1 - p1) ** 2) / 2);
});

test("accuracyByDescription is a macro average over descriptions", () => {
  const rows = [
    row({ normalizedDescription: "x", correct: true }),
    row({ normalizedDescription: "x", correct: true }),
    row({ normalizedDescription: "x", correct: true }),
    row({ normalizedDescription: "y", correct: false }),
  ];
  const s = m.summarize(rows, { t: 4, lambda: 10, weights: [1, 1, 1, 1] });
  near(s.accuracyByDescription, 0.5);
  near(s.accuracy, 0.75);
});

test("auroc is the Mann-Whitney statistic with ties at 0.5", () => {
  const rows = [
    row({ confidence: 7, correct: true }),
    row({ confidence: 6, correct: true }),
    row({ confidence: 2, correct: false }),
    row({ confidence: 6, correct: false }),
  ];
  const s = m.summarize(rows, { t: 4, lambda: 10, weights: [1, 1, 1, 1] });
  near(s.auroc, 0.875);
  const only = m.summarize([row()], { t: 4, lambda: 10, weights: [1] });
  assert.ok(Number.isNaN(only.auroc));
});

test("sweepThreshold and bestThreshold", () => {
  const rows = tenRows();
  const weights = rows.map(() => 0.1);
  const sweep = m.sweepThreshold(rows, weights, 10);
  assert.equal(sweep.length, 7);
  assert.deepEqual(sweep.map((x) => x.t), [1, 2, 3, 4, 5, 6, 7]);
  near(sweep[6].reviewRate, 1);
  near(sweep[6].cost, 1);
  near(sweep[3].cost, 1.1);
  // t=6 flags the wrong row (cost 1) plus the c=4 row: 0.2 review, no silent error.
  near(sweep[5].cost, 0.2);
  assert.equal(m.bestThreshold(sweep), 6);
  assert.equal(
    m.bestThreshold([
      { t: 1, cost: 1, reviewRate: 0, silentErrorRate: 0 },
      { t: 2, cost: 1, reviewRate: 0, silentErrorRate: 0 },
    ]),
    1,
  );
});

test("pairedBootstrap", () => {
  const a = [1, 0, 1, 1];
  const w = [0.25, 0.25, 0.25, 0.25];
  assert.deepEqual(m.pairedBootstrap(a, a, w), { meanDiff: 0, low: 0, high: 0 });
  const r = m.pairedBootstrap([1, 1, 1, 1], [0, 0, 0, 0], w, 200, 7);
  near(r.meanDiff, 1);
  near(r.low, 1);
  near(r.high, 1);
  const r2 = m.pairedBootstrap([1, 0, 1, 0, 1, 1], [0, 0, 1, 1, 0, 0], [1, 1, 1, 1, 1, 1], 500, 3);
  const r3 = m.pairedBootstrap([1, 0, 1, 0, 1, 1], [0, 0, 1, 1, 0, 0], [1, 1, 1, 1, 1, 1], 500, 3);
  assert.deepEqual(r2, r3);
  near(r2.meanDiff, 1 / 3);
  assert.ok(r2.low <= r2.meanDiff + 1e-9 && r2.high >= r2.meanDiff - 1e-9);
  assert.throws(() => m.pairedBootstrap([1], [1, 2], [1]));
});

test("mcnemarExact", () => {
  const r = m.mcnemarExact(
    [true, true, true, true, true, true, true],
    [false, false, false, false, false, false, true],
  );
  assert.equal(r.b, 6);
  assert.equal(r.c, 0);
  near(r.pValue, 0.03125);
  const r2 = m.mcnemarExact([false, false, false, false, false, false], [true, true, true, true, true, true]);
  assert.equal(r2.b, 0);
  assert.equal(r2.c, 6);
  near(r2.pValue, 0.03125);
  assert.equal(m.mcnemarExact([true], [true]).pValue, 1);
  near(m.mcnemarExact([true, false], [false, true]).pValue, 1);
  assert.throws(() => m.mcnemarExact([true], []));
});

test("bestThreshold treats costs equal up to float summation as tied", () => {
  // 1 wrong at c=6, 3 correct at c=7, 9 correct at c=6, equal weights 1/13.
  // cost(1..6) are all 10/13 in exact arithmetic, so the lowest t wins.
  const n = 13;
  const rows = [
    row({ confidence: 6, correct: false }),
    ...Array.from({ length: 3 }, () => row({ confidence: 7, correct: true })),
    ...Array.from({ length: 9 }, () => row({ confidence: 6, correct: true })),
  ];
  const sweep = m.sweepThreshold(rows, rows.map(() => 1 / n), 10);
  for (let t = 0; t < 6; t++) near(sweep[t].cost, 10 / 13);
  assert.equal(m.bestThreshold(sweep), 1);
});

test("bestThreshold rejects an empty sweep", () => {
  assert.throws(() => m.bestThreshold([]), {
    name: "Error",
    message: /empty/,
  });
});

test("a missing answer counts as invalid even when the invalid flag is false", () => {
  const missing = row({ predicted: null, confidence: 7, correct: true, invalid: false });
  assert.equal(m.rowCost(missing, 4, 10), 1);
  const rows = [missing, row({ confidence: 7, correct: true })];
  const s = m.summarize(rows, { t: 4, lambda: 10, weights: [1, 1] });
  near(s.invalidRate, 0.5);
  near(s.accuracy, 0.5);
  near(s.reviewRate, 0.5);
  near(s.silentErrorRate, 0);
  near(s.cost, 0.5);
  assert.equal(s.reliability[0].n, 1);
  assert.equal(s.reliability[0].accuracy, 0);
  near(s.auroc, 1);
  near(s.accuracyByDescription, 0.5);
});

test("an invalid row counts as c = 1 and wrong in brier, auroc and reliability", () => {
  const invalid = row({ confidence: 7, correct: true, invalid: true });
  const rows = [invalid, row({ confidence: 2, correct: true })];
  const s = m.summarize(rows, { t: 4, lambda: 10, weights: [1, 1] });
  // Invalid: p(1) = 1/14 against 0. Valid: p(2) = 3/14 against 1.
  near(s.brier, ((1 / 14) ** 2 + (1 - 3 / 14) ** 2) / 2);
  // The only correct row (c=2) outranks the invalid row (c=1).
  near(s.auroc, 1);
  assert.equal(s.reliability[0].n, 1);
  assert.equal(s.reliability[0].accuracy, 0);
  assert.equal(s.reliability[6].n, 0);
});
