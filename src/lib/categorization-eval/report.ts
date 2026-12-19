// Threshold sweep and variant comparison over saved benchmark rows
// (`npm run eval:sweep`). Pure: no model calls, no I/O.
import {
  balancedWeights,
  bestThreshold,
  mcnemarExact,
  pairedBootstrap,
  rowCost,
  summarize,
  sweepThreshold,
  type Summary,
} from "./metrics";
import type { RowResult } from "./types";

export const PRODUCTION_T = 4;
export const DECISION_LAMBDA = 10;
const TOLERANCE = 1e-9;
const HALVES = ["tune", "test"] as const;
type Half = (typeof HALVES)[number];

export interface RunConfigLike {
  numCtx: number;
  batchSize: number;
  k: number;
}

/** A rows.jsonl line: a RowResult plus the runner's back-off flag and config. */
export type SweepRow = RowResult & { superseded?: boolean; config?: RunConfigLike | null };

/** One run folder's rows, identified by its run id (the folder name). */
export interface RunInput {
  runId: string;
  rows: SweepRow[];
}

export interface KpiSet {
  t: number;
  rows: number;
  /** Category-balanced within the half. */
  weighted: Summary;
  /** Every row counts the same. */
  unweighted: Summary;
}

/** Row-weighted by the card sampling weights, so it describes the real card mix. */
export interface CardMix {
  t: number;
  rows: number;
  accuracy: number;
  silentErrorRate: number;
}

export interface SourceKpis {
  atT4: KpiSet;
  atTStar: KpiSet | null;
}

export interface HalfReport {
  rows: number;
  distinctRows: number;
  repeats: number;
  /** Weighted, at lambda 10. */
  sweep: Array<{ t: number; cost: number; reviewRate: number; silentErrorRate: number }>;
  atT4: KpiSet;
  /** At the variant's tune t*; null when there is no tune t*. */
  atTStar: KpiSet | null;
  /**
   * The same KPI block on each source's rows alone, category-balanced within
   * that source.
   */
  bySource: Record<string, SourceKpis>;
  /** Card rows weighted by their sampling weights; null without card rows. */
  cardMix: { atT4: CardMix; atTStar: CardMix | null } | null;
  /** At t* when there is one, otherwise at t = 4. */
  splits: {
    source: Record<string, KpiSet>;
    provider: Record<string, KpiSet>;
    kind: Record<string, KpiSet>;
    categorySource: Record<string, KpiSet>;
  };
  promptTokensPerRow: number | null;
  wallMsPerRow: number | null;
}

export interface LambdaEntry {
  lambda: number;
  tStar: number | null;
  halves: Partial<Record<Half, { costAtT4: number; costAtTStar: number | null }>>;
}

export interface VariantReport {
  /** The entry id: `variant@runId`, or the bare variant id for a single pool. */
  variant: string;
  variantId: string;
  runId: string | null;
  /** Configs of the entry's decision rows (all rows when none is left). */
  configs: RunConfigLike[];
  /** The entry id plus its config, for tables. */
  label: string;
  /** Where t* came from: "own" tune rows, the run id given by --tstar-from, or null. */
  tStarSource: string | null;
  rows: number;
  decisionRows: number;
  excluded: { superseded: number; resourceLimited: number; truncated: number };
  tStar: number | null;
  halves: Partial<Record<Half, HalfReport>>;
  lambdaTable: LambdaEntry[];
}

export interface Headlines {
  cost: number;
  brier: number;
  silentErrorRate: number;
}

export interface PairedComparison {
  variant: string;
  baseline: string;
  /** The half the decision is made on: test when both sides have it, else tune. */
  half: Half | null;
  tVariant: number;
  tBaseline: number;
  tStarVariant: number | null;
  tStarBaseline: number | null;
  /** (row id, repeat) pairs present on both sides. */
  pairs: number;
  /** (row id, repeat) results present on one side only. */
  droppedPairs: number;
  /** Distinct gold rows with at least one common repeat: the bootstrap and McNemar units. */
  pairedRows: number;
  variantKpis: Headlines | null;
  baselineKpis: Headlines | null;
  /**
   * Weighted mean over gold rows of the variant minus baseline cost (each
   * side's cost averaged over the common repeats), with a 95% bootstrap
   * interval that resamples gold rows, not repeats.
   */
  costDiff: { meanDiff: number; low: number; high: number } | null;
  mcnemar: { b: number; c: number; pValue: number } | null;
  costLower: boolean;
  brierLower: boolean;
  silentNotHigher: boolean;
  ciExcludesZero: boolean;
  headlinesDisagree: boolean;
  wins: boolean;
  note: string | null;
}

export interface Comparison {
  /** The baseline variant id (per-run mode) or entry id (global mode). */
  baseline: string;
  /** per-run: each entry against the baseline variant of its own run. global: one baseline entry. */
  baselineMode: "per-run" | "global";
  /** Run id whose tune half supplies t* to entries without tune rows. */
  tStarFrom: string | null;
  productionT: number;
  lambda: number;
  lambdas: number[];
  variants: Record<string, VariantReport>;
  comparisons: PairedComparison[];
}

const isInvalid = (r: RowResult) => r.invalid || r.predicted === null;
// Rows written before source and weight were recorded are bank rows.
const sourceOf = (r: RowResult) => r.source ?? "bank";
const samplingWeight = (r: RowResult) => r.weight ?? 1;
const effCorrect = (r: RowResult) => !isInvalid(r) && r.correct;

function isExcluded(r: SweepRow): boolean {
  return Boolean(r.superseded || r.resourceLimited || r.truncated);
}

/**
 * Category-balanced weight per row id, from the scored gold labels (a trip
 * version counts as its everyday category) of the distinct
 * row ids (one repeat's worth). Every repeat of a row gets the same weight;
 * summarize normalizes by the total, so each repeat carries equal mass.
 */
function weightById(rows: RowResult[]): Map<number, number> {
  const first = new Map<number, RowResult>();
  for (const r of rows) if (!first.has(r.rowId)) first.set(r.rowId, r);
  const distinct = [...first.values()];
  const w = balancedWeights(distinct);
  return new Map(distinct.map((r, i) => [r.rowId, w[i]]));
}

function kpiSet(rows: RowResult[], weights: Map<number, number>, t: number): KpiSet {
  return {
    t,
    rows: rows.length,
    weighted: summarize(rows, {
      t,
      lambda: DECISION_LAMBDA,
      weights: rows.map((r) => weights.get(r.rowId) as number),
    }),
    unweighted: summarize(rows, { t, lambda: DECISION_LAMBDA, weights: rows.map(() => 1) }),
  };
}

function groupBy(rows: RowResult[], key: (r: RowResult) => string): Map<string, RowResult[]> {
  const groups = new Map<string, RowResult[]>();
  for (const r of rows) {
    const k = key(r);
    if (!groups.has(k)) groups.set(k, []);
    (groups.get(k) as RowResult[]).push(r);
  }
  return groups;
}

function bySource(rows: RowResult[], tStar: number | null): Record<string, SourceKpis> {
  const groups = groupBy(rows, sourceOf);
  const out: Record<string, SourceKpis> = {};
  for (const k of [...groups.keys()].sort()) {
    const rs = groups.get(k) as RowResult[];
    const w = weightById(rs);
    out[k] = { atT4: kpiSet(rs, w, PRODUCTION_T), atTStar: tStar === null ? null : kpiSet(rs, w, tStar) };
  }
  return out;
}

function cardMixAt(cards: RowResult[], t: number): CardMix {
  const s = summarize(cards, { t, lambda: DECISION_LAMBDA, weights: cards.map(samplingWeight) });
  return { t, rows: cards.length, accuracy: s.accuracy, silentErrorRate: s.silentErrorRate };
}

function cardMixOf(rows: RowResult[], tStar: number | null): HalfReport["cardMix"] {
  const cards = rows.filter((r) => sourceOf(r) === "card");
  if (cards.length === 0) return null;
  return { atT4: cardMixAt(cards, PRODUCTION_T), atTStar: tStar === null ? null : cardMixAt(cards, tStar) };
}

function sweepOf(rows: RowResult[], weights: Map<number, number>, lambda: number) {
  return sweepThreshold(
    rows,
    rows.map((r) => weights.get(r.rowId) as number),
    lambda,
  );
}

function splitBy(
  rows: RowResult[],
  weights: Map<number, number>,
  t: number,
  key: (r: RowResult) => string,
): Record<string, KpiSet> {
  const groups = groupBy(rows, key);
  const out: Record<string, KpiSet> = {};
  for (const k of [...groups.keys()].sort()) out[k] = kpiSet(groups.get(k) as RowResult[], weights, t);
  return out;
}

/**
 * promptTokens and durationMs are per batch, repeated on every row of the
 * batch. Each row gets its batch's figure divided by the batch's decision
 * rows, so a batch counts once even when it spans both halves.
 */
function perRowCost(rows: RowResult[]): Map<RowResult, { tokens: number | null; ms: number }> {
  const sizes = new Map<string, number>();
  const key = (r: RowResult) => `${r.repeat}|${r.batchIndex}`;
  for (const r of rows) sizes.set(key(r), (sizes.get(key(r)) ?? 0) + 1);
  const out = new Map<RowResult, { tokens: number | null; ms: number }>();
  for (const r of rows) {
    const n = sizes.get(key(r)) as number;
    out.set(r, { tokens: r.promptTokens === null ? null : r.promptTokens / n, ms: r.durationMs / n });
  }
  return out;
}

function tuneTStar(rows: RowResult[], lambda: number): number | null {
  const tune = rows.filter((r) => r.half === "tune");
  if (tune.length === 0) return null;
  return bestThreshold(sweepOf(tune, weightById(tune), lambda));
}

interface Entry {
  id: string;
  variantId: string;
  runId: string | null;
  rows: SweepRow[];
  /** Rows of the same variant id from the --tstar-from run, if any. */
  tStarRows: SweepRow[] | null;
  tStarRunId: string | null;
}

const configText = (c: RunConfigLike) => `ctx ${c.numCtx}, batch ${c.batchSize}, k ${c.k}`;

function configsOf(rows: SweepRow[]): RunConfigLike[] {
  const seen = new Map<string, RunConfigLike>();
  for (const r of rows) {
    if (!r.config) continue;
    const c = { numCtx: r.config.numCtx, batchSize: r.config.batchSize, k: r.config.k };
    seen.set(JSON.stringify(c), c);
  }
  return [...seen.values()];
}

function variantReport(entry: Entry, lambdas: number[]): VariantReport {
  const variant = entry.id;
  const all = entry.rows;
  const decision = all.filter((r) => !isExcluded(r));
  // t* comes from the entry's own tune rows; a test-only entry borrows the
  // tune half of the --tstar-from run for the same variant id.
  const hasTune = (rs: SweepRow[]) => rs.some((r) => r.half === "tune");
  let tStarRows: RowResult[] = decision;
  let tStarSource: string | null = hasTune(decision) ? "own" : null;
  if (tStarSource === null && entry.tStarRows) {
    const borrowed = entry.tStarRows.filter((r) => !isExcluded(r));
    if (hasTune(borrowed)) {
      tStarRows = borrowed;
      tStarSource = entry.tStarRunId;
    }
  }
  const tStar = tuneTStar(tStarRows, DECISION_LAMBDA);
  const shares = perRowCost(decision);
  const halves: Partial<Record<Half, HalfReport>> = {};
  for (const half of HALVES) {
    const rows = decision.filter((r) => r.half === half);
    if (rows.length === 0) continue;
    const weights = weightById(rows);
    const tSplit = tStar ?? PRODUCTION_T;
    let tokens = 0;
    let tokensKnown = 0;
    let ms = 0;
    for (const r of rows) {
      const s = shares.get(r) as { tokens: number | null; ms: number };
      ms += s.ms;
      if (s.tokens !== null) {
        tokens += s.tokens;
        tokensKnown += 1;
      }
    }
    halves[half] = {
      rows: rows.length,
      distinctRows: weights.size,
      repeats: new Set(rows.map((r) => r.repeat)).size,
      sweep: sweepOf(rows, weights, DECISION_LAMBDA),
      atT4: kpiSet(rows, weights, PRODUCTION_T),
      atTStar: tStar === null ? null : kpiSet(rows, weights, tStar),
      bySource: bySource(rows, tStar),
      cardMix: cardMixOf(rows, tStar),
      splits: {
        source: splitBy(rows, weights, tSplit, sourceOf),
        provider: splitBy(rows, weights, tSplit, (r) => r.provider),
        kind: splitBy(rows, weights, tSplit, (r) => r.naturalKind),
        categorySource: splitBy(rows, weights, tSplit, (r) => r.categorySource),
      },
      promptTokensPerRow: tokensKnown > 0 ? tokens / tokensKnown : null,
      wallMsPerRow: ms / rows.length,
    };
  }

  const lambdaTable = lambdas.map((lambda): LambdaEntry => {
    const t = tuneTStar(tStarRows, lambda);
    const entry: LambdaEntry = { lambda, tStar: t, halves: {} };
    for (const half of HALVES) {
      const rows = decision.filter((r) => r.half === half);
      if (rows.length === 0) continue;
      const w = weightById(rows);
      const weights = rows.map((r) => w.get(r.rowId) as number);
      const cost = (tt: number) => summarize(rows, { t: tt, lambda, weights }).cost;
      entry.halves[half] = { costAtT4: cost(PRODUCTION_T), costAtTStar: t === null ? null : cost(t) };
    }
    return entry;
  });

  const configs = configsOf(decision.length > 0 ? decision : all);
  return {
    variant,
    variantId: entry.variantId,
    runId: entry.runId,
    configs,
    label: configs.length === 0 ? variant : `${variant} (${configs.map(configText).join("; ")})`,
    tStarSource,
    rows: all.length,
    decisionRows: decision.length,
    excluded: {
      superseded: all.filter((r) => r.superseded).length,
      resourceLimited: all.filter((r) => r.resourceLimited).length,
      truncated: all.filter((r) => r.truncated).length,
    },
    tStar,
    halves,
    lambdaTable,
  };
}

function headlines(rows: RowResult[], weights: number[], t: number): Headlines {
  const s = summarize(rows, { t, lambda: DECISION_LAMBDA, weights });
  return { cost: s.cost, brier: s.brier, silentErrorRate: s.silentErrorRate };
}

function compareOne(
  variant: string,
  baseline: string,
  vRows: RowResult[],
  bRows: RowResult[],
  vReport: VariantReport,
  bReport: VariantReport,
): PairedComparison {
  const tStarVariant = vReport.tStar;
  const tStarBaseline = bReport.tStar;
  const tVariant = tStarVariant ?? PRODUCTION_T;
  const tBaseline = tStarBaseline ?? PRODUCTION_T;
  const half: Half | null = (["test", "tune"] as const).find(
    (h) => vReport.halves[h] && bReport.halves[h],
  ) ?? null;
  const base: PairedComparison = {
    variant,
    baseline,
    half,
    tVariant,
    tBaseline,
    tStarVariant,
    tStarBaseline,
    pairs: 0,
    droppedPairs: 0,
    pairedRows: 0,
    variantKpis: null,
    baselineKpis: null,
    costDiff: null,
    mcnemar: null,
    costLower: false,
    brierLower: false,
    silentNotHigher: false,
    ciExcludesZero: false,
    headlinesDisagree: false,
    wins: false,
    note: null,
  };
  if (half === null) return { ...base, note: "no half shared with the baseline" };

  const key = (r: RowResult) => `${r.rowId}|${r.repeat}`;
  const vMap = new Map(vRows.filter((r) => r.half === half).map((r) => [key(r), r]));
  const bMap = new Map(bRows.filter((r) => r.half === half).map((r) => [key(r), r]));
  const keys = [...vMap.keys()].filter((k) => bMap.has(k));
  const dropped = vMap.size + bMap.size - 2 * keys.length;
  const vp = keys.map((k) => vMap.get(k) as RowResult);
  const bp = keys.map((k) => bMap.get(k) as RowResult);
  if (keys.length === 0) {
    return { ...base, droppedPairs: dropped, note: "no paired rows" };
  }
  const w = weightById(bp);
  const weights = bp.map((r) => w.get(r.rowId) as number);
  const variantKpis = headlines(vp, weights, tVariant);
  const baselineKpis = headlines(bp, weights, tBaseline);
  // Repeats of one gold row are not independent samples, so the bootstrap and
  // McNemar work per gold row: cost is averaged over the common repeats, and
  // correctness is the majority over them (a tie counts as wrong).
  const perRow = new Map<number, { v: RowResult[]; b: RowResult[] }>();
  keys.forEach((_, i) => {
    const id = bp[i].rowId;
    if (!perRow.has(id)) perRow.set(id, { v: [], b: [] });
    const entry = perRow.get(id) as { v: RowResult[]; b: RowResult[] };
    entry.v.push(vp[i]);
    entry.b.push(bp[i]);
  });
  const rowIds = [...perRow.keys()];
  const meanCost = (rs: RowResult[], t: number) =>
    rs.reduce((sum, r) => sum + rowCost(r, t, DECISION_LAMBDA), 0) / rs.length;
  const majority = (rs: RowResult[]) => 2 * rs.filter(effCorrect).length > rs.length;
  const groups = rowIds.map((id) => perRow.get(id) as { v: RowResult[]; b: RowResult[] });
  const costDiff = pairedBootstrap(
    groups.map((g) => meanCost(g.v, tVariant)),
    groups.map((g) => meanCost(g.b, tBaseline)),
    rowIds.map((id) => w.get(id) as number),
  );
  const mcnemar = mcnemarExact(groups.map((g) => majority(g.v)), groups.map((g) => majority(g.b)));
  const costLower = variantKpis.cost < baselineKpis.cost - TOLERANCE;
  const brierLower = variantKpis.brier < baselineKpis.brier - TOLERANCE;
  const silentNotHigher = variantKpis.silentErrorRate <= baselineKpis.silentErrorRate + TOLERANCE;
  const ciExcludesZero = costDiff.high < 0;
  const haveTStars = tStarVariant !== null && tStarBaseline !== null;
  return {
    ...base,
    pairs: keys.length,
    droppedPairs: dropped,
    pairedRows: rowIds.length,
    variantKpis,
    baselineKpis,
    costDiff,
    mcnemar,
    costLower,
    brierLower,
    silentNotHigher,
    ciExcludesZero,
    headlinesDisagree: costLower !== brierLower,
    wins: haveTStars && costLower && brierLower && silentNotHigher && ciExcludesZero,
    note: haveTStars ? null : "no tune t*, compared at t = 4 and cannot win",
  };
}

function decisionOf(entry: Entry): SweepRow[] {
  return entry.rows.filter((r) => !isExcluded(r));
}

function missingBaseline(variant: string, baseline: string, note: string): PairedComparison {
  return {
    variant,
    baseline,
    half: null,
    tVariant: PRODUCTION_T,
    tBaseline: PRODUCTION_T,
    tStarVariant: null,
    tStarBaseline: null,
    pairs: 0,
    droppedPairs: 0,
    pairedRows: 0,
    variantKpis: null,
    baselineKpis: null,
    costDiff: null,
    mcnemar: null,
    costLower: false,
    brierLower: false,
    silentNotHigher: false,
    ciExcludesZero: false,
    headlinesDisagree: false,
    wins: false,
    note,
  };
}

function buildComparison(
  entries: Entry[],
  baseline: string,
  baselineMode: "per-run" | "global",
  tStarFrom: string | null,
  lambdas: number[],
): Comparison {
  const variants: Record<string, VariantReport> = {};
  for (const e of entries) variants[e.id] = variantReport(e, lambdas);
  const byId = new Map(entries.map((e) => [e.id, e]));
  const isBaseline = (e: Entry) => (baselineMode === "global" ? e.id === baseline : e.variantId === baseline);
  const comparisons = entries
    .filter((e) => !isBaseline(e))
    .map((e) => {
      const baseId = baselineMode === "global" ? baseline : `${baseline}@${e.runId}`;
      const base = byId.get(baseId);
      if (!base) return missingBaseline(e.id, baseId, `no ${baseline} in run ${e.runId}; not compared`);
      return compareOne(e.id, baseId, decisionOf(e), decisionOf(base), variants[e.id], variants[baseId]);
    });
  return {
    baseline,
    baselineMode,
    tStarFrom,
    productionT: PRODUCTION_T,
    lambda: DECISION_LAMBDA,
    lambdas,
    variants,
    comparisons,
  };
}

function groupByVariant(rows: SweepRow[]): Array<[string, SweepRow[]]> {
  const byVariant = new Map<string, SweepRow[]>();
  for (const r of rows) {
    if (!byVariant.has(r.variant)) byVariant.set(r.variant, []);
    (byVariant.get(r.variant) as SweepRow[]).push(r);
  }
  return [...byVariant.entries()];
}

/** One pool of rows: every variant against `baseline`, entries keyed by variant id. */
export function compareVariants(
  rows: SweepRow[],
  baseline: string,
  lambdas: number[] = [3, 10, 30],
): Comparison {
  const groups = groupByVariant(rows);
  if (!groups.some(([v]) => v === baseline)) {
    throw new Error(`baseline ${baseline} has no rows; variants: ${groups.map(([v]) => v).join(", ") || "none"}`);
  }
  const ordered = [...groups.filter(([v]) => v === baseline), ...groups.filter(([v]) => v !== baseline)];
  const entries = ordered.map(([v, rs]): Entry => ({
    id: v,
    variantId: v,
    runId: null,
    rows: rs,
    tStarRows: null,
    tStarRunId: null,
  }));
  return buildComparison(entries, baseline, "global", null, lambdas);
}

/**
 * Several run folders (ruling R18). Every (variant, run) is an entry
 * `variant@runId`; the same variant id may appear in several runs.
 * - `baseline` without "@" (default V0): each entry is compared with that
 *   variant from its own run.
 * - `baseline` "variant@runId": one global baseline for every other entry,
 *   paired by row id and repeat (for config points across runs).
 * - `tStarFrom`: entries without tune rows take t* from that run's tune rows
 *   for the same variant id. Without it they have no t* and cannot win.
 */
export function compareRuns(
  runs: RunInput[],
  opts: { baseline: string; tStarFrom?: RunInput | null; lambdas?: number[] },
): Comparison {
  const lambdas = opts.lambdas ?? [3, 10, 30];
  const baselineMode = opts.baseline.includes("@") ? "global" : "per-run";
  const tStarGroups = opts.tStarFrom ? new Map(groupByVariant(opts.tStarFrom.rows)) : null;
  const entries: Entry[] = [];
  for (const run of runs) {
    const groups = groupByVariant(run.rows);
    const ordered =
      baselineMode === "per-run"
        ? [...groups.filter(([v]) => v === opts.baseline), ...groups.filter(([v]) => v !== opts.baseline)]
        : groups;
    for (const [v, rs] of ordered) {
      entries.push({
        id: `${v}@${run.runId}`,
        variantId: v,
        runId: run.runId,
        rows: rs,
        tStarRows: tStarGroups?.get(v) ?? null,
        tStarRunId: opts.tStarFrom?.runId ?? null,
      });
    }
  }
  const ids = entries.map((e) => e.id);
  if (baselineMode === "global" && !ids.includes(opts.baseline)) {
    throw new Error(`baseline ${opts.baseline} has no rows; entries: ${ids.join(", ") || "none"}`);
  }
  if (baselineMode === "per-run" && !entries.some((e) => e.variantId === opts.baseline)) {
    throw new Error(`baseline ${opts.baseline} has no rows in any run; entries: ${ids.join(", ") || "none"}`);
  }
  return buildComparison(entries, opts.baseline, baselineMode, opts.tStarFrom?.runId ?? null, lambdas);
}

// ---------- markdown ----------

const fmt = (x: number | null | undefined, digits = 3) =>
  x === null || x === undefined || !Number.isFinite(x) ? "n/a" : x.toFixed(digits);
const tStarText = (t: number | null) => (t === null ? "n/a (no tune rows)" : String(t));
const tStarWithSource = (v: VariantReport) =>
  v.tStarSource && v.tStarSource !== "own" ? `${tStarText(v.tStar)} (from ${v.tStarSource})` : tStarText(v.tStar);

function table(header: string[], body: string[][]): string[] {
  return [
    `| ${header.join(" | ")} |`,
    `|${header.map(() => "---").join("|")}|`,
    ...body.map((cells) => `| ${cells.join(" | ")} |`),
  ];
}

function kpiCells(k: KpiSet): string[] {
  return [
    String(k.t),
    String(k.rows),
    fmt(k.weighted.cost),
    fmt(k.weighted.brier),
    fmt(k.unweighted.cost),
    fmt(k.unweighted.brier),
    fmt(k.weighted.accuracy),
    fmt(k.unweighted.accuracy),
    fmt(k.unweighted.accuracyByDescription),
    fmt(k.unweighted.reviewRate),
    fmt(k.unweighted.silentErrorRate),
    fmt(k.unweighted.auroc),
    fmt(k.unweighted.invalidRate),
  ];
}

const KPI_HEADER = [
  "t",
  "Rows",
  "Cost",
  "Brier",
  "Cost (unweighted)",
  "Brier (unweighted)",
  "Accuracy (balanced)",
  "Accuracy per row",
  "Accuracy per description",
  "Review rate",
  "Silent error rate",
  "AUROC",
  "Invalid rate",
];

export function renderComparison(c: Comparison): string {
  const variants = Object.values(c.variants);
  const lines: string[] = [
    "# Categorization benchmark: threshold sweep and comparison",
    "",
    c.baselineMode === "global"
      ? `Baseline ${c.baseline} for every entry. Lambda ${c.lambda}`
      : `Baseline ${c.baseline} from each entry's own run. Lambda ${c.lambda} for decisions, production threshold t = ${c.productionT}; a row is flagged for review when its confidence c <= t.`,
    "Cost and Brier are category-balanced within each half (rare categories pooled); unweighted values are shown alongside. Rate columns are unweighted. Repeats are pooled.",
    "t* is the best threshold on the tune half; the test half is evaluated at that t*, never tuned on.",
    ...(c.tStarFrom
      ? [`Entries without tune rows take t* from run ${c.tStarFrom} (same variant id).`]
      : []),
    "Entries are named variant@run (a bare variant id when there is a single pool), with the config of their decision rows (ctx = num_ctx, batch = batch size, k = examples).",
    "",
    "## Excluded rows",
    "",
    "Rows from an abandoned back-off attempt (superseded), resource-limited rows and truncated rows never enter a decision. A row can carry more than one flag.",
    "",
    ...table(
      ["Variant", "Rows", "Decision rows", "Superseded", "Resource-limited", "Truncated"],
      variants.map((v) => [
        v.label,
        String(v.rows),
        String(v.decisionRows),
        String(v.excluded.superseded),
        String(v.excluded.resourceLimited),
        String(v.excluded.truncated),
      ]),
    ),
    "",
    "## Threshold sweep (lambda 10, weighted)",
    "",
  ];
  for (const v of variants) {
    lines.push(`### ${v.label}: t* = ${tStarWithSource(v)}`, "");
    for (const half of HALVES) {
      const h = v.halves[half];
      if (!h) continue;
      lines.push(
        `${half}, ${h.rows} rows (${h.distinctRows} distinct, ${h.repeats} repeat${h.repeats === 1 ? "" : "s"}):`,
        "",
        ...table(
          ["t", "Cost", "Review rate", "Silent error rate"],
          h.sweep.map((s) => [
            s.t === v.tStar ? `**${s.t}**` : String(s.t),
            fmt(s.cost),
            fmt(s.reviewRate),
            fmt(s.silentErrorRate),
          ]),
        ),
        "",
      );
    }
  }

  lines.push("## KPIs", "");
  const kpiBody: string[][] = [];
  for (const v of variants) {
    for (const half of HALVES) {
      const h = v.halves[half];
      if (!h) continue;
      kpiBody.push([v.label, half, ...kpiCells(h.atT4), fmt(h.promptTokensPerRow, 1), fmt(h.wallMsPerRow, 1)]);
      if (h.atTStar && h.atTStar.t !== PRODUCTION_T) {
        kpiBody.push([v.label, `${half} (t*)`, ...kpiCells(h.atTStar), fmt(h.promptTokensPerRow, 1), fmt(h.wallMsPerRow, 1)]);
      }
    }
  }
  lines.push(
    ...table(["Variant", "Half", ...KPI_HEADER, "Prompt tokens per row", "Wall ms per row"], kpiBody),
    "",
    "## KPIs by source",
    "",
    "The KPI block on each source's rows alone, category-balanced within the source and half.",
    "",
  );
  const sourceBody: string[][] = [];
  for (const v of variants) {
    for (const half of HALVES) {
      const h = v.halves[half];
      if (!h) continue;
      for (const [source, k] of Object.entries(h.bySource)) {
        sourceBody.push([v.label, half, source, ...kpiCells(k.atT4)]);
        if (k.atTStar && k.atTStar.t !== PRODUCTION_T) {
          sourceBody.push([v.label, `${half} (t*)`, source, ...kpiCells(k.atTStar)]);
        }
      }
    }
  }
  lines.push(...table(["Variant", "Half", "Source", ...KPI_HEADER], sourceBody), "");
  const mixBody: string[][] = [];
  for (const v of variants) {
    for (const half of HALVES) {
      const mix = v.halves[half]?.cardMix;
      if (!mix) continue;
      for (const [label, m] of [[half, mix.atT4], [`${half} (t*)`, mix.atTStar]] as const) {
        if (!m || (label !== half && m.t === PRODUCTION_T)) continue;
        mixBody.push([v.label, label, "card mix (sampling-weighted)", String(m.t), String(m.rows), fmt(m.accuracy), fmt(m.silentErrorRate)]);
      }
    }
  }
  if (mixBody.length > 0) {
    lines.push(
      "Card rows weighted by their sampling weights (1 / inclusion probability), so the figures describe the real card mix rather than the sample.",
      "",
      ...table(["Variant", "Half", "Line", "t", "Rows", "Accuracy", "Silent error rate"], mixBody),
      "",
    );
  }
  lines.push("## Reliability (accuracy per confidence level, unweighted)", "");
  const relBody: string[][] = [];
  for (const v of variants) {
    for (const half of HALVES) {
      const h = v.halves[half];
      if (!h) continue;
      relBody.push([
        v.label,
        half,
        ...h.atT4.unweighted.reliability.map((l) => (l.n === 0 ? "-" : `${fmt(l.accuracy, 2)} (${l.n})`)),
      ]);
    }
  }
  lines.push(...table(["Variant", "Half", "c=1", "c=2", "c=3", "c=4", "c=5", "c=6", "c=7"], relBody), "");

  lines.push("## Splits (at t*, or t = 4 without one)", "");
  const splitBody: string[][] = [];
  for (const v of variants) {
    for (const half of HALVES) {
      const h = v.halves[half];
      if (!h) continue;
      for (const [by, groups] of [
        ["source", h.splits.source],
        ["bank", h.splits.provider],
        ["kind", h.splits.kind],
        ["category source", h.splits.categorySource],
      ] as const) {
        for (const [name, k] of Object.entries(groups)) {
          splitBody.push([v.label, half, `${by}: ${name}`, ...kpiCells(k)]);
        }
      }
    }
  }
  lines.push(...table(["Variant", "Half", "Split", ...KPI_HEADER], splitBody), "");

  lines.push(
    "## Lambda sensitivity",
    "",
    "t* is re-derived on the tune half for each lambda. Decisions always use lambda 10.",
    "",
  );
  const lambdaBody: string[][] = [];
  for (const v of variants) {
    for (const e of v.lambdaTable) {
      lambdaBody.push([
        v.label,
        String(e.lambda),
        tStarText(e.tStar),
        fmt(e.halves.tune?.costAtT4),
        fmt(e.halves.tune?.costAtTStar),
        fmt(e.halves.test?.costAtT4),
        fmt(e.halves.test?.costAtTStar),
      ]);
    }
  }
  lines.push(
    ...table(
      ["Variant", "Lambda", "t*", "Tune cost at t = 4", "Tune cost at t*", "Test cost at t = 4", "Test cost at t*"],
      lambdaBody,
    ),
    "",
  );

  lines.push(
    "## Comparison",
    "",
    "Each side at its own tune t*. Results are paired by row id and repeat; a result present on one side only is dropped. This table uses the paired results only, so its cost, Brier and silent error rate can differ from the KPI table above; the Pairs column gives the paired results, the distinct gold rows and the dropped results per variant.",
    "Cost difference is variant minus baseline (negative is better). The paired bootstrap 95% interval resamples gold rows, not repeats: each row's cost is averaged over the repeats both sides have, and the row keeps its category-balanced weight. McNemar is a cross-check on per-row correctness, the majority over the common repeats (a tie counts as wrong).",
    "A variant wins when cost and Brier are both lower, the silent error rate is not higher, and the interval lies below zero. The spec says \"if the two headlines disagree, cost decides\"; this tool requires both, so a disagreement is flagged for the maintainer to rule at Gate 2.",
    "",
  );
  if (c.comparisons.length === 0) {
    lines.push("No other variant in the inputs.", "");
  } else {
    lines.push(
      ...table(
        [
          "Variant",
          "Baseline",
          "Half",
          "t* (variant / baseline)",
          "Pairs (rows, dropped)",
          "Cost (variant / baseline)",
          "Brier (variant / baseline)",
          "Silent error rate (variant / baseline)",
          "Cost difference [95% CI]",
          "McNemar b, c, p",
          "Headlines disagree",
          "Wins",
        ],
        c.comparisons.map((x) => [
          c.variants[x.variant]?.label ?? x.variant,
          c.variants[x.baseline]?.label ?? x.baseline,
          x.half ?? "n/a",
          `${tStarText(x.tStarVariant)} / ${tStarText(x.tStarBaseline)}`,
          `${x.pairs} (${x.pairedRows} rows, ${x.droppedPairs} dropped)`,
          `${fmt(x.variantKpis?.cost)} / ${fmt(x.baselineKpis?.cost)}`,
          `${fmt(x.variantKpis?.brier)} / ${fmt(x.baselineKpis?.brier)}`,
          `${fmt(x.variantKpis?.silentErrorRate)} / ${fmt(x.baselineKpis?.silentErrorRate)}`,
          x.costDiff
            ? `${fmt(x.costDiff.meanDiff)} [${fmt(x.costDiff.low)}, ${fmt(x.costDiff.high)}]`
            : "n/a",
          x.mcnemar ? `${x.mcnemar.b}, ${x.mcnemar.c}, ${fmt(x.mcnemar.pValue)}` : "n/a",
          x.headlinesDisagree ? "yes (spec: cost decides; wins requires both, maintainer to rule at Gate 2)" : "no",
          x.wins ? "yes" : "no",
        ]),
      ),
      "",
    );
    const notes = c.comparisons.filter((x) => x.note);
    if (notes.length > 0) lines.push(...notes.map((x) => `- ${x.variant}: ${x.note}`), "");
  }
  return `${lines.join("\n")}\n`;
}
