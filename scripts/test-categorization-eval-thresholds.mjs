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

const ct = await import("../src/lib/categorization-eval/class-thresholds.ts");
const metrics = await import("../src/lib/categorization-eval/metrics.ts");
const { compareRuns, renderComparison } = await import("../src/lib/categorization-eval/report.ts");

const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} not within ${eps} of ${b}`);
const OPTS = { lambda: 10, r: 1 };

let nextId = 1;
function row(over = {}) {
  return {
    rowId: nextId++,
    variant: "V0",
    repeat: 0,
    seed: 1,
    half: "tune",
    provider: "ollama",
    naturalKind: "expense",
    categorySource: "user",
    normalizedDescription: `shop ${nextId % 11}`,
    group: "Food",
    gold: "Alpha",
    predicted: "Alpha",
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

/** `count` rows predicted as `category` at `confidence`, the first `wrong` of them wrong. */
function cell(category, confidence, count, wrong = 0, over = {}) {
  return Array.from({ length: count }, (_, i) =>
    row({
      predicted: category,
      gold: i < wrong ? "Other" : category,
      correct: i >= wrong,
      confidence,
      ...over,
    }),
  );
}

const ones = (rows) => rows.map(() => 1);

test("a reliable category gets a lower threshold", () => {
  const rows = [...cell("A", 5, 40), ...cell("B", 5, 40, 20)];
  const p = ct.fitClassPolicy(rows, ones(rows), { ...OPTS, m: 0 });
  assert.ok(p.byClass.A <= 4, `A got ${p.byClass.A}`);
  assert.ok(p.byClass.B >= 5, `B got ${p.byClass.B}`);
  assert.equal(p.m, 0);
});

test("infinite strength reproduces the global threshold", () => {
  const rows = [
    ...cell("A", 3, 30, 15),
    ...cell("A", 7, 20),
    ...cell("B", 5, 25, 2),
    ...cell("C", 2, 4, 4),
    ...cell("D", 6, 9),
  ];
  const p = ct.fitClassPolicy(rows, ones(rows), { ...OPTS, m: Infinity });
  assert.deepEqual(Object.keys(p.byClass).sort(), ["A", "B", "C", "D"]);
  for (const t of Object.values(p.byClass)) assert.equal(t, p.global);
  const sweep = metrics.sweepThreshold(rows, ones(rows), 10);
  assert.equal(p.global, metrics.bestThreshold(sweep));
});

test("a category with two rows is pulled to the global threshold at m = 20", () => {
  const big = [...cell("G", 3, 30, 15), ...cell("G", 5, 40), ...cell("G", 7, 30)];
  const small = cell("C", 3, 2);
  const rows = [...big, ...small];
  const raw = ct.fitClassPolicy(rows, ones(rows), { ...OPTS, m: 0 });
  const shrunk = ct.fitClassPolicy(rows, ones(rows), { ...OPTS, m: 20 });
  assert.equal(shrunk.global, 3);
  assert.ok(raw.byClass.C < 3, "raw fit accepts the two correct rows");
  // Same decisions as global at every level that has rows (3, 5, 7). Level 4
  // has no rows anywhere: its banded prior says review, so t_C may be 4.
  for (const k of [3, 5, 7]) {
    assert.equal(k <= shrunk.byClass.C, k <= shrunk.global, `level ${k}`);
  }
  for (const r of small) assert.equal(ct.policyReviews(r, shrunk), true);
});

test("invalid predictions are always reviewed", () => {
  const policy = { global: 0, byClass: { A: 0 }, m: 0 };
  assert.equal(ct.policyReviews(row({ predicted: "A", invalid: true, confidence: 7 }), policy), true);
  assert.equal(ct.policyReviews(row({ predicted: null, invalid: false, confidence: 7 }), policy), true);
  assert.equal(ct.policyReviews(row({ predicted: "A", confidence: 7 }), policy), false);
  // Invalid rows never enter A's cells: as wrong accepts they would push A to review.
  const rows = [
    ...cell("A", 5, 40),
    ...cell("A", 5, 10, 10, { invalid: true }),
    ...cell("A", 5, 10, 10, { predicted: null }),
  ];
  const p = ct.fitClassPolicy(rows, ones(rows), { ...OPTS, m: 0 });
  assert.ok(p.byClass.A <= 4, `A got ${p.byClass.A}`);
  assert.deepEqual(Object.keys(p.byClass), ["A"]);
  // Under the policy, an invalid row costs r even at t = 0.
  near(ct.policyCost([row({ invalid: true, correct: false })], [1], { global: 0, byClass: {}, m: 0 }, 10), 1);
});

test("clopperPearsonUpper matches the exact two-sided 95% bound", () => {
  near(ct.clopperPearsonUpper(0, 10), 0.3085, 5e-4);
  near(ct.clopperPearsonUpper(5, 10), 0.813, 5e-4);
  near(ct.clopperPearsonUpper(10, 10), 1);
  near(ct.clopperPearsonUpper(0, 0), 1);
  assert.ok(ct.clopperPearsonUpper(1, 100) < ct.clopperPearsonUpper(1, 20));
});

test("tierOf labels reliable, normal and unreliable categories", () => {
  assert.equal(ct.tierOf({ upper: 0.04, pointByT: [0.2, 0.2, 0.2, 0.2, 0.2, 0.2, 0.2] }), "reliable");
  assert.equal(ct.tierOf({ upper: 0.3, pointByT: [0.2, 0.2, 0.2, 0.15, 0.12, 0.11, 0.5] }), "unreliable");
  assert.equal(ct.tierOf({ upper: 0.3, pointByT: [0.2, 0.2, 0.2, 0.15, 0.05, 0.11, 0.5] }), "normal");
  assert.equal(ct.tierOf({ upper: 1, pointByT: [NaN, NaN, NaN, NaN, NaN, NaN, NaN] }), "normal");
});

test("chooseStrength never puts a description in its own fold's training rows", () => {
  const rows = [];
  for (let d = 0; d < 23; d++) {
    for (let i = 0; i < 4; i++) {
      rows.push(...cell(d % 3 === 0 ? "B" : "A", 3 + (i % 5), 1, d % 3 === 0 && i < 2 ? 1 : 0, {
        normalizedDescription: `desc ${d}`,
      }));
    }
  }
  const folds = ct.descriptionFolds(rows, 5);
  assert.equal(folds.length, rows.length);
  const foldOf = new Map();
  rows.forEach((r, i) => {
    assert.ok(folds[i] >= 0 && folds[i] < 5);
    const seen = foldOf.get(r.normalizedDescription);
    if (seen !== undefined) assert.equal(folds[i], seen, `${r.normalizedDescription} split across folds`);
    foldOf.set(r.normalizedDescription, folds[i]);
  });
  assert.equal(new Set(folds).size, 5);

  const grid = [0, 2, 5, 10, 20, 50, Infinity];
  const res = ct.chooseStrength(rows, ones(rows), { ...OPTS, grid, folds: 5 });
  assert.ok(grid.includes(res.m));
  assert.deepEqual(Object.keys(res.cvCost).sort(), grid.map(String).sort());
  const best = Math.min(...Object.values(res.cvCost));
  near(res.cvCost[String(res.m)], best);
});

test("policyCost with every t_c equal to t equals v1 summarize().cost at t", () => {
  const rows = [
    ...cell("A", 2, 5, 3),
    ...cell("A", 6, 7, 1),
    ...cell("B", 4, 6, 2),
    ...cell("B", 7, 9),
    ...cell("C", 1, 3, 1),
    ...cell("A", 1, 2, 2, { invalid: true }),
  ];
  const weights = metrics.balancedWeights(rows);
  for (let t = 1; t <= 7; t++) {
    const policy = { global: t, byClass: { A: t, B: t, C: t }, m: 0 };
    near(ct.policyCost(rows, weights, policy, 10), metrics.summarize(rows, { t, lambda: 10, weights }).cost);
  }
});

test("card sampling weights are normalized to the card share", () => {
  const rows = [
    row({ source: "card", weight: 4 }),
    row({ source: "card", weight: 2 }),
    row({ source: "bank" }),
    row({}),
  ];
  const w = ct.normalizedSamplingWeights(rows);
  near(w[0], 4 / 3);
  near(w[1], 2 / 3);
  assert.equal(w[2], 1);
  assert.equal(w[3], 1);
  near(w[0] + w[1], 2);
});

test("the sweep reports per-category thresholds and the global comparison", () => {
  const rows = [];
  for (const half of ["tune", "test"]) {
    rows.push(
      ...cell("A", 5, 30, 0, { half }),
      ...cell("B", 5, 30, 15, { half }),
      ...cell("A", 2, 10, 6, { half }),
      ...cell("B", 7, 10, 0, { half }),
      ...cell("A", 1, 2, 2, { half, invalid: true }),
    );
  }
  rows.forEach((r, i) => {
    r.normalizedDescription = `desc ${i % 17}`;
  });
  const c = compareRuns([{ runId: "run-a", rows }], { baseline: "V0", perClass: true });
  const pc = c.variants["V0@run-a"].perClass;
  assert.ok(pc, "perClass report present");
  assert.deepEqual(pc.categories.map((x) => x.category).sort(), ["A", "B"]);
  assert.equal(pc.global, c.variants["V0@run-a"].tStar);
  assert.ok(pc.test);
  assert.equal(typeof pc.test.replaces, "boolean");
  const md = renderComparison(c);
  assert.match(md, /## Per-category thresholds/);
  assert.match(md, /\| A \|/);
  const without = compareRuns([{ runId: "run-a", rows }], { baseline: "V0" });
  assert.equal(without.variants["V0@run-a"].perClass, null);
  assert.doesNotMatch(renderComparison(without), /## Per-category thresholds/);
});

test("cells count gold rows: three repeats give the same thresholds as one", () => {
  // Band edge: 12 gold rows at confidence 3 stay under the 20-row band rule
  // only when repeats are not counted three times.
  const once = [
    ...cell("A", 3, 12, 3),
    ...cell("A", 1, 6, 1),
    ...cell("B", 3, 2),
    ...cell("B", 6, 10, 1),
    ...cell("C", 2, 3),
  ];
  const thrice = [0, 1, 2].flatMap((repeat) => once.map((r) => ({ ...r, repeat })));
  for (const m of [0, 2, 5, 20, 50]) {
    const a = ct.fitClassPolicy(once, ones(once), { ...OPTS, m });
    const b = ct.fitClassPolicy(thrice, ones(thrice), { ...OPTS, m });
    assert.deepEqual(b.byClass, a.byClass, `m = ${m}`);
    assert.equal(b.global, a.global);
  }
});

test("a category with no rows at low levels still reviews them like the global threshold", () => {
  const big = [
    ...cell("G", 2, 30, 15),
    ...cell("G", 3, 30, 12),
    ...cell("G", 5, 40),
    ...cell("G", 7, 30),
  ];
  const small = cell("S", 7, 5);
  const rows = [...big, ...small];
  for (const m of [0, 2, 5, 20]) {
    const p = ct.fitClassPolicy(rows, ones(rows), { ...OPTS, m });
    assert.equal(p.global, 3);
    // Pooled error at levels 2 and 3 is above r / lambda = 0.1, so S reviews them.
    assert.ok(p.byClass.S >= 3, `m = ${m}: S got ${p.byClass.S}`);
    assert.equal(ct.policyReviews(row({ predicted: "S", confidence: 2 }), p), true);
    assert.equal(ct.policyReviews(row({ predicted: "S", confidence: 7 }), p), false);
  }
});

test("a category with rows at every level is unchanged by the unseen-level tie-break", () => {
  const rows = [];
  for (const k of [1, 2, 3]) rows.push(...cell("F", k, 20, 10));
  for (const k of [4, 5, 6, 7]) rows.push(...cell("F", k, 20));
  for (const m of [0, 5]) {
    assert.equal(ct.fitClassPolicy(rows, ones(rows), { ...OPTS, m }).byClass.F, 3, `m = ${m}`);
  }
});
