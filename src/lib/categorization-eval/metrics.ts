import type { RowResult } from "./types";

export const RARE_GROUP = "rare";
const LEVELS = [1, 2, 3, 4, 5, 6, 7];

export interface Summary {
  cost: number;
  brier: number;
  accuracy: number;
  accuracyByDescription: number;
  reviewRate: number;
  silentErrorRate: number;
  auroc: number;
  /** One entry per confidence level 1..7. Levels with n = 0 are kept, with accuracy NaN. */
  reliability: Array<{ c: number; n: number; accuracy: number }>;
  invalidRate: number;
}

export function groupOf(
  category: string,
  counts: Map<string, number>,
  rareThreshold = 5,
): string {
  return (counts.get(category) ?? 0) < rareThreshold ? RARE_GROUP : category;
}

/**
 * One weight per row, in input order, summing to 1: every group gets equal
 * mass. Groups use the scored gold label (`goldScored`, where a trip version
 * counts as its everyday category) when present, else the stored `gold`.
 */
export function balancedWeights(
  rows: Array<{ gold: string; goldScored?: string }>,
  rareThreshold = 5,
): number[] {
  const labels = rows.map((r) => r.goldScored ?? r.gold);
  const counts = new Map<string, number>();
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
  const groups = labels.map((label) => groupOf(label, counts, rareThreshold));
  const groupSizes = new Map<string, number>();
  for (const g of groups) groupSizes.set(g, (groupSizes.get(g) ?? 0) + 1);
  const k = groupSizes.size;
  return groups.map((g) => 1 / (k * (groupSizes.get(g) as number)));
}

export function brierP(c: number): number {
  return (c - 0.5) / 7;
}

// Invalid answers count as wrong with confidence 1. A missing prediction is
// invalid even if the flag was not set.
const isInvalid = (r: RowResult) => r.invalid || r.predicted === null;
const effConfidence = (r: RowResult) => (isInvalid(r) ? 1 : r.confidence);
const effCorrect = (r: RowResult) => (isInvalid(r) ? false : r.correct);

export function rowCost(row: RowResult, t: number, lambda: number): number {
  if (effConfidence(row) <= t) return 1;
  return effCorrect(row) ? 0 : lambda;
}

function checkWeights(rows: unknown[], weights: number[]) {
  if (rows.length !== weights.length) {
    throw new Error(
      `weights length ${weights.length} does not match rows length ${rows.length}`,
    );
  }
}

// NaN for empty input or zero total weight (0 / 0).
function weightedRate(
  rows: RowResult[],
  weights: number[],
  f: (r: RowResult) => number,
): number {
  let num = 0;
  let den = 0;
  for (let i = 0; i < rows.length; i++) {
    num += weights[i] * f(rows[i]);
    den += weights[i];
  }
  return num / den;
}

// Unweighted Mann-Whitney AUROC of confidence as a score for correctness,
// ties count 0.5. NaN when either class is empty.
function auroc(rows: RowResult[]): number {
  const pos: number[] = [];
  const neg: number[] = [];
  for (const r of rows) (effCorrect(r) ? pos : neg).push(effConfidence(r));
  if (pos.length === 0 || neg.length === 0) return NaN;
  let wins = 0;
  for (const p of pos) {
    for (const n of neg) wins += p > n ? 1 : p === n ? 0.5 : 0;
  }
  return wins / (pos.length * neg.length);
}

export function summarize(
  rows: RowResult[],
  opts: { t: number; lambda: number; weights: number[] },
): Summary {
  const { t, lambda, weights } = opts;
  checkWeights(rows, weights);

  const byDescription = new Map<string, { n: number; ok: number }>();
  for (const r of rows) {
    const d = byDescription.get(r.normalizedDescription) ?? { n: 0, ok: 0 };
    d.n += 1;
    if (effCorrect(r)) d.ok += 1;
    byDescription.set(r.normalizedDescription, d);
  }
  let descSum = 0;
  for (const d of byDescription.values()) descSum += d.ok / d.n;

  const reliability = LEVELS.map((c) => {
    const at = rows.filter((r) => effConfidence(r) === c);
    const ok = at.filter(effCorrect).length;
    return { c, n: at.length, accuracy: at.length ? ok / at.length : NaN };
  });

  return {
    cost: weightedRate(rows, weights, (r) => rowCost(r, t, lambda)),
    brier: weightedRate(rows, weights, (r) => {
      const d = brierP(effConfidence(r)) - (effCorrect(r) ? 1 : 0);
      return d * d;
    }),
    accuracy: weightedRate(rows, weights, (r) => (effCorrect(r) ? 1 : 0)),
    accuracyByDescription: descSum / byDescription.size,
    reviewRate: weightedRate(rows, weights, (r) => (effConfidence(r) <= t ? 1 : 0)),
    silentErrorRate: weightedRate(rows, weights, (r) =>
      effConfidence(r) > t && !effCorrect(r) ? 1 : 0,
    ),
    auroc: auroc(rows),
    reliability,
    invalidRate: weightedRate(rows, weights, (r) => (isInvalid(r) ? 1 : 0)),
  };
}

export function sweepThreshold(
  rows: RowResult[],
  weights: number[],
  lambda: number,
): Array<{ t: number; cost: number; reviewRate: number; silentErrorRate: number }> {
  checkWeights(rows, weights);
  return LEVELS.map((t) => {
    const s = summarize(rows, { t, lambda, weights });
    return {
      t,
      cost: s.cost,
      reviewRate: s.reviewRate,
      silentErrorRate: s.silentErrorRate,
    };
  });
}

const COST_TOLERANCE = 1e-9;

/**
 * Lowest cost; ties go to the lower t. Costs are float sums, so costs within
 * COST_TOLERANCE count as tied.
 */
export function bestThreshold(sweep: Array<{ t: number; cost: number }>): number {
  if (sweep.length === 0) throw new Error("bestThreshold needs a non-empty sweep");
  let best = sweep[0];
  for (const s of sweep) {
    const diff = s.cost - best.cost;
    if (diff < -COST_TOLERANCE || (Math.abs(diff) <= COST_TOLERANCE && s.t < best.t)) {
      best = s;
    }
  }
  return best.t;
}

/** Seeded PRNG returning floats in [0, 1). Shared by the bootstrap and the benchmark shuffle. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = a;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Weighted mean of a - b with a percentile bootstrap interval: rows are
 * resampled with replacement (seeded mulberry32), and the 95% bounds are the
 * sorted resample means at index floor(q * (iterations - 1)) for q = 0.025, 0.975.
 */
export function pairedBootstrap(
  a: number[],
  b: number[],
  weights: number[],
  iterations = 2000,
  seed = 1,
): { meanDiff: number; low: number; high: number } {
  if (a.length !== b.length || a.length !== weights.length) {
    throw new Error("a, b and weights must have the same length");
  }
  const n = a.length;
  const diff = a.map((x, i) => x - b[i]);
  const mean = (idx: (i: number) => number) => {
    let num = 0;
    let den = 0;
    for (let i = 0; i < n; i++) {
      const j = idx(i);
      num += weights[j] * diff[j];
      den += weights[j];
    }
    return num / den;
  };
  const meanDiff = mean((i) => i);
  const rand = mulberry32(seed);
  const samples: number[] = [];
  for (let it = 0; it < iterations; it++) {
    samples.push(mean(() => Math.floor(rand() * n)));
  }
  samples.sort((x, y) => x - y);
  const at = (q: number) => samples[Math.floor(q * (samples.length - 1))];
  return { meanDiff, low: at(0.025), high: at(0.975) };
}

export function mcnemarExact(
  aCorrect: boolean[],
  bCorrect: boolean[],
): { b: number; c: number; pValue: number } {
  if (aCorrect.length !== bCorrect.length) {
    throw new Error("aCorrect and bCorrect must have the same length");
  }
  let b = 0;
  let c = 0;
  for (let i = 0; i < aCorrect.length; i++) {
    if (aCorrect[i] && !bCorrect[i]) b++;
    else if (!aCorrect[i] && bCorrect[i]) c++;
  }
  const n = b + c;
  if (n === 0) return { b, c, pValue: 1 };
  const k = Math.min(b, c);
  const logFact = [0];
  for (let i = 1; i <= n; i++) logFact.push(logFact[i - 1] + Math.log(i));
  let tail = 0;
  for (let i = 0; i <= k; i++) {
    tail += Math.exp(logFact[n] - logFact[i] - logFact[n - i] - n * Math.LN2);
  }
  return { b, c, pValue: Math.min(1, 2 * tail) };
}
