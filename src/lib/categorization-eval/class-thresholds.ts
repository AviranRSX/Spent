// Per-category review thresholds by empirical-Bayes shrinkage toward the
// pooled error rate (spec: "Per-category thresholds (part 2)"). Pure.
//
// A row predicted as category c with confidence k is reviewed when k <= t_c.
// An invalid or missing prediction has no category: it is always reviewed and
// never enters a category's cells.
import { bestThreshold, mulberry32, sweepThreshold } from "./metrics";
import type { RowResult } from "./types";

export interface ClassPolicy {
  /** v1 t* on the same rows and weights; used for categories with no rows. */
  global: number;
  byClass: Record<string, number>;
  /** Prior strength in pseudo-rows; Infinity means the global threshold everywhere. */
  m: number;
}

export type Tier = "reliable" | "normal" | "unreliable";

export const SHRINKAGE_GRID = [0, 2, 5, 10, 20, 50, Infinity];
const LEVELS = [1, 2, 3, 4, 5, 6, 7];
const THRESHOLDS = [0, 1, 2, 3, 4, 5, 6, 7];
/** A level with fewer weighted rows than this borrows its band's pooled rate. */
const BAND_MIN_ROWS = 20;
const TOLERANCE = 1e-9;
const FOLD_SEED = 1;

const isInvalid = (r: RowResult) => r.invalid || r.predicted === null;

/** The scored prediction: a trip version counts as its everyday category. */
export function predictedCategory(r: RowResult): string | null {
  if (isInvalid(r)) return null;
  return r.predictedScored ?? r.predicted;
}

function checkWeights(rows: unknown[], weights: number[]) {
  if (rows.length !== weights.length) {
    throw new Error(`weights length ${weights.length} does not match rows length ${rows.length}`);
  }
}

/**
 * Card sampling weights normalized to the card share: card rows' weights
 * (1 / inclusion probability) are scaled so they sum to the number of card
 * rows passed in (mean card weight 1), and bank rows keep 1. The card rows
 * then keep their share of the sample while a heavily sampled small category
 * does not dominate the cell counts.
 */
export function normalizedSamplingWeights(rows: RowResult[]): number[] {
  let cardSum = 0;
  let cardCount = 0;
  for (const r of rows) {
    if ((r.source ?? "bank") !== "card") continue;
    cardSum += r.weight ?? 1;
    cardCount += 1;
  }
  const scale = cardSum > 0 ? cardCount / cardSum : 1;
  return rows.map((r) => ((r.source ?? "bank") === "card" ? (r.weight ?? 1) * scale : 1));
}

/** Results per gold row id among the rows passed in (its repeats). */
export function repeatCounts(rows: RowResult[]): Map<number, number> {
  const counts = new Map<number, number>();
  for (const r of rows) counts.set(r.rowId, (counts.get(r.rowId) ?? 0) + 1);
  return counts;
}

/**
 * Cell weights in gold rows: the normalized sampling weight times the
 * caller's (category-balanced) weight, divided by the row's number of
 * repeats, then rescaled so the total equals the number of distinct gold
 * rows. A gold row contributes total weight 1 (times its card and balanced
 * weights) across its repeats, so m is a pseudo-count of gold rows and the
 * 20-row band rule reads as gold rows.
 */
function cellWeights(rows: RowResult[], weights: number[]): number[] {
  const sampling = normalizedSamplingWeights(rows);
  const reps = repeatCounts(rows);
  const raw = rows.map((r, i) => (sampling[i] * weights[i]) / (reps.get(r.rowId) as number));
  const sum = raw.reduce((a, b) => a + b, 0);
  return sum > 0 ? raw.map((w) => (w * reps.size) / sum) : raw;
}

/** v1 t* (lambda cost, r = 1) on the rows and weights given. */
function globalThreshold(rows: RowResult[], weights: number[], lambda: number): number {
  return bestThreshold(sweepThreshold(rows, weights, lambda));
}

const bandOf = (k: number): number[] | null => (k <= 4 ? [1, 2, 3, 4] : k >= 6 ? [6, 7] : null);

export function fitClassPolicy(
  rows: RowResult[],
  weights: number[],
  opts: { lambda: number; r: number; m: number },
): ClassPolicy {
  checkWeights(rows, weights);
  const { lambda, r, m } = opts;
  const global = rows.length > 0 ? globalThreshold(rows, weights, lambda) : 0;
  const w = cellWeights(rows, weights);

  const cells = new Map<string, { n: number[]; e: number[] }>();
  const nAll = new Array(8).fill(0);
  const eAll = new Array(8).fill(0);
  rows.forEach((row, i) => {
    const c = predictedCategory(row);
    if (c === null) return;
    const k = row.confidence;
    if (!cells.has(c)) cells.set(c, { n: new Array(8).fill(0), e: new Array(8).fill(0) });
    const cell = cells.get(c) as { n: number[]; e: number[] };
    cell.n[k] += w[i];
    nAll[k] += w[i];
    if (!row.correct) {
      cell.e[k] += w[i];
      eAll[k] += w[i];
    }
  });

  const byClass: Record<string, number> = {};
  if (m === Infinity) {
    for (const c of cells.keys()) byClass[c] = global;
    return { global, byClass, m };
  }

  const sum = (xs: number[], ks: number[]) => ks.reduce((s, k) => s + xs[k], 0);
  const nTotal = sum(nAll, LEVELS);
  const overall = nTotal > 0 ? sum(eAll, LEVELS) / nTotal : 0;
  const pooled = LEVELS.map((k) => {
    const band = bandOf(k);
    if (nAll[k] < BAND_MIN_ROWS && band !== null && sum(nAll, band) > 0) {
      return sum(eAll, band) / sum(nAll, band);
    }
    return nAll[k] > 0 ? eAll[k] / nAll[k] : overall;
  });
  const pBar = (k: number) => pooled[k - 1];

  // Levels a category has no rows at add nothing to the spec's cost, so
  // thresholds that differ only there tie. Ties are broken by the prior
  // expected cost of those unseen levels (r if reviewed, lambda * pBar if
  // accepted), then by the lower t, so a category with no low-confidence rows
  // still reviews the levels the pooled rate says to review.
  for (const [c, { n, e }] of cells) {
    let bestT = 0;
    let bestCost = Infinity;
    let bestUnseen = Infinity;
    for (const t of THRESHOLDS) {
      let cost = 0;
      let unseen = 0;
      for (const k of LEVELS) {
        if (n[k] === 0) unseen += k <= t ? r : lambda * pBar(k);
        else if (k <= t) cost += n[k] * r;
        else cost += n[k] * lambda * ((e[k] + m * pBar(k)) / (n[k] + m));
      }
      const tiedCost = Math.abs(cost - bestCost) <= TOLERANCE;
      if (cost < bestCost - TOLERANCE || (tiedCost && unseen < bestUnseen - TOLERANCE)) {
        bestCost = cost;
        bestUnseen = unseen;
        bestT = t;
      }
    }
    byClass[c] = bestT;
  }
  return { global, byClass, m };
}

export function policyReviews(row: RowResult, policy: ClassPolicy): boolean {
  const c = predictedCategory(row);
  if (c === null) return true;
  return row.confidence <= (policy.byClass[c] ?? policy.global);
}

/** One row's cost under a policy: r when reviewed, lambda for a silent error. */
export function policyRowCost(row: RowResult, policy: ClassPolicy, lambda: number, r = 1): number {
  if (policyReviews(row, policy)) return r;
  return row.correct ? 0 : lambda;
}

/**
 * Weighted mean per-row cost, in v1's unit (r = 1). Equals v1
 * summarize().cost when every t_c is the same t >= 1; at t = 0 v1 accepts an
 * invalid row while a policy always reviews it.
 */
export function policyCost(
  rows: RowResult[],
  weights: number[],
  policy: ClassPolicy,
  lambda: number,
): number {
  checkWeights(rows, weights);
  let num = 0;
  let den = 0;
  rows.forEach((row, i) => {
    num += weights[i] * policyRowCost(row, policy, lambda);
    den += weights[i];
  });
  return num / den;
}

/**
 * Fold per row: distinct normalized descriptions are shuffled (seeded) and
 * dealt round robin, so every row of a description (repeats included) lands
 * in one fold and never informs its own threshold.
 */
export function descriptionFolds(rows: RowResult[], folds: number): number[] {
  const descriptions = [...new Set(rows.map((r) => r.normalizedDescription))].sort();
  const rand = mulberry32(FOLD_SEED);
  for (let i = descriptions.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [descriptions[i], descriptions[j]] = [descriptions[j], descriptions[i]];
  }
  const foldOf = new Map(descriptions.map((d, i) => [d, i % folds]));
  return rows.map((r) => foldOf.get(r.normalizedDescription) as number);
}

/**
 * Prior strength m by grouped cross-validation: each fold is scored by a
 * policy fit on the other folds, and cvCost is the weighted mean held-out
 * cost over all rows (v1 unit, repeats pooled as in v1). Ties go to the
 * larger m: closer to the global policy, so the simpler choice wins when the
 * data cannot tell them apart.
 */
export function chooseStrength(
  rows: RowResult[],
  weights: number[],
  opts: { lambda: number; r: number; grid: number[]; folds: number },
): { m: number; cvCost: Record<string, number> } {
  checkWeights(rows, weights);
  const { lambda, r, grid } = opts;
  const folds = opts.folds ?? 5;
  if (grid.length === 0) throw new Error("chooseStrength needs a non-empty grid");
  const foldOf = descriptionFolds(rows, folds);
  const cvCost: Record<string, number> = {};
  let bestM = grid[0];
  let best = Infinity;
  for (const m of [...grid].sort((a, b) => a - b)) {
    const cost = new Array(rows.length).fill(0);
    for (let f = 0; f < folds; f++) {
      const held = rows.map((_, i) => i).filter((i) => foldOf[i] === f);
      if (held.length === 0) continue;
      const train = rows.map((_, i) => i).filter((i) => foldOf[i] !== f);
      const policy =
        train.length > 0
          ? fitClassPolicy(train.map((i) => rows[i]), train.map((i) => weights[i]), { lambda, r, m })
          : { global: 0, byClass: {}, m };
      for (const i of held) cost[i] = policyRowCost(rows[i], policy, lambda, r);
    }
    let num = 0;
    let den = 0;
    rows.forEach((_, i) => {
      num += weights[i] * cost[i];
      den += weights[i];
    });
    const value = num / den;
    cvCost[String(m)] = value;
    if (value < best - TOLERANCE || Math.abs(value - best) <= TOLERANCE) {
      best = Math.min(best, value);
      bestM = m;
    }
  }
  return { m: bestM, cvCost };
}

// ---------- Clopper-Pearson ----------

function logGamma(x: number): number {
  // Lanczos approximation (g = 7, n = 9).
  const c = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
    -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6,
    1.5056327351493116e-7,
  ];
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - logGamma(1 - x);
  const xx = x - 1;
  let a = c[0];
  const t = xx + 7.5;
  for (let i = 1; i < 9; i++) a += c[i] / (xx + i);
  return 0.5 * Math.log(2 * Math.PI) + (xx + 0.5) * Math.log(t) - t + Math.log(a);
}

// Continued fraction for the incomplete beta function (Numerical Recipes betacf).
function betaContinuedFraction(x: number, a: number, b: number): number {
  const tiny = 1e-300;
  let c = 1;
  let d = 1 - ((a + b) * x) / (a + 1);
  if (Math.abs(d) < tiny) d = tiny;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= 300; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((a + m2 - 1) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < tiny) d = tiny;
    c = 1 + aa / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (a + b + m) * x) / ((a + m2) * (a + m2 + 1));
    d = 1 + aa * d;
    if (Math.abs(d) < tiny) d = tiny;
    c = 1 + aa / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 1e-14) break;
  }
  return h;
}

/** Regularized incomplete beta I_x(a, b). */
function incompleteBeta(x: number, a: number, b: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const front = Math.exp(
    logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x),
  );
  if (x < (a + 1) / (a + b + 2)) return (front * betaContinuedFraction(x, a, b)) / a;
  return 1 - (front * betaContinuedFraction(1 - x, b, a)) / b;
}

/**
 * Exact two-sided (1 - alpha) Clopper-Pearson upper bound on a binomial rate:
 * the 1 - alpha/2 quantile of Beta(errors + 1, n - errors). 1 when n = 0 or
 * errors = n.
 */
export function clopperPearsonUpper(errors: number, n: number, alpha = 0.05): number {
  if (n <= 0 || errors >= n) return 1;
  const a = errors + 1;
  const b = n - errors;
  const target = 1 - alpha / 2;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 100; i++) {
    const mid = (lo + hi) / 2;
    if (incompleteBeta(mid, a, b) < target) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/**
 * reliable: the upper bound on the silent-error rate is below 5%.
 * unreliable: the point silent-error rate among accepted rows is above 10% at
 * every t_c < 7 that accepts something (NaN entries, no accepted rows, are
 * skipped). Otherwise normal.
 */
export function tierOf(stats: { upper: number; pointByT: number[] }): Tier {
  if (stats.upper < 0.05) return "reliable";
  const known = stats.pointByT.filter((p) => Number.isFinite(p));
  if (known.length > 0 && known.every((p) => p > 0.1)) return "unreliable";
  return "normal";
}
