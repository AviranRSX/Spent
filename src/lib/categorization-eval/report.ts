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

/** A rows.jsonl line: a RowResult plus the runner's back-off flag. */
export type SweepRow = RowResult & { superseded?: boolean };

export interface KpiSet {
  t: number;
  rows: number;
  /** Category-balanced within the half. */
  weighted: Summary;
  /** Every row counts the same. */
  unweighted: Summary;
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
  /** At t* when there is one, otherwise at t = 4. */
  splits: {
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
  variant: string;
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
  baseline: string;
  productionT: number;
  lambda: number;
  lambdas: number[];
  variants: Record<string, VariantReport>;
  comparisons: PairedComparison[];
}

const isInvalid = (r: RowResult) => r.invalid || r.predicted === null;
const effCorrect = (r: RowResult) => !isInvalid(r) && r.correct;

function isExcluded(r: SweepRow): boolean {
  return Boolean(r.superseded || r.resourceLimited || r.truncated);
}

/**
 * Category-balanced weight per row id, from the gold labels of the distinct
 * row ids (one repeat's worth). Every repeat of a row gets the same weight;
 * summarize normalizes by the total, so each repeat carries equal mass.
 */
function weightById(rows: RowResult[]): Map<number, number> {
  const gold = new Map<number, string>();
  for (const r of rows) if (!gold.has(r.rowId)) gold.set(r.rowId, r.gold);
  const ids = [...gold.keys()];
  const w = balancedWeights(ids.map((id) => ({ gold: gold.get(id) as string })));
  return new Map(ids.map((id, i) => [id, w[i]]));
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
  const groups = new Map<string, RowResult[]>();
  for (const r of rows) {
    const k = key(r);
    if (!groups.has(k)) groups.set(k, []);
    (groups.get(k) as RowResult[]).push(r);
  }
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

function variantReport(variant: string, all: SweepRow[], lambdas: number[]): VariantReport {
  const decision = all.filter((r) => !isExcluded(r));
  const tStar = tuneTStar(decision, DECISION_LAMBDA);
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
      splits: {
        provider: splitBy(rows, weights, tSplit, (r) => r.provider),
        kind: splitBy(rows, weights, tSplit, (r) => r.naturalKind),
        categorySource: splitBy(rows, weights, tSplit, (r) => r.categorySource),
      },
      promptTokensPerRow: tokensKnown > 0 ? tokens / tokensKnown : null,
      wallMsPerRow: ms / rows.length,
    };
  }

  const lambdaTable = lambdas.map((lambda): LambdaEntry => {
    const t = tuneTStar(decision, lambda);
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

  return {
    variant,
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

export function compareVariants(
  rows: SweepRow[],
  baseline: string,
  lambdas: number[] = [3, 10, 30],
): Comparison {
  const order: string[] = [];
  const byVariant = new Map<string, SweepRow[]>();
  for (const r of rows) {
    if (!byVariant.has(r.variant)) {
      byVariant.set(r.variant, []);
      order.push(r.variant);
    }
    (byVariant.get(r.variant) as SweepRow[]).push(r);
  }
  if (!byVariant.has(baseline)) {
    throw new Error(`baseline ${baseline} has no rows; variants: ${order.join(", ") || "none"}`);
  }
  const ids = [baseline, ...order.filter((v) => v !== baseline)];
  const variants: Record<string, VariantReport> = {};
  for (const id of ids) variants[id] = variantReport(id, byVariant.get(id) as SweepRow[], lambdas);
  const decision = (id: string) => (byVariant.get(id) as SweepRow[]).filter((r) => !isExcluded(r));
  const comparisons = ids
    .filter((id) => id !== baseline)
    .map((id) =>
      compareOne(id, baseline, decision(id), decision(baseline), variants[id], variants[baseline]),
    );
  return {
    baseline,
    productionT: PRODUCTION_T,
    lambda: DECISION_LAMBDA,
    lambdas,
    variants,
    comparisons,
  };
}

// ---------- markdown ----------

const fmt = (x: number | null | undefined, digits = 3) =>
  x === null || x === undefined || !Number.isFinite(x) ? "n/a" : x.toFixed(digits);
const tStarText = (t: number | null) => (t === null ? "n/a (no tune rows)" : String(t));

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
    `Baseline ${c.baseline}. Lambda ${c.lambda} for decisions, production threshold t = ${c.productionT}; a row is flagged for review when its confidence c <= t.`,
    "Cost and Brier are category-balanced within each half (rare categories pooled); unweighted values are shown alongside. Rate columns are unweighted. Repeats are pooled.",
    "t* is the best threshold on the tune half; the test half is evaluated at that t*, never tuned on.",
    "",
    "## Excluded rows",
    "",
    "Rows from an abandoned back-off attempt (superseded), resource-limited rows and truncated rows never enter a decision. A row can carry more than one flag.",
    "",
    ...table(
      ["Variant", "Rows", "Decision rows", "Superseded", "Resource-limited", "Truncated"],
      variants.map((v) => [
        v.variant,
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
    lines.push(`### ${v.variant}: t* = ${tStarText(v.tStar)}`, "");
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
      kpiBody.push([v.variant, half, ...kpiCells(h.atT4), fmt(h.promptTokensPerRow, 1), fmt(h.wallMsPerRow, 1)]);
      if (h.atTStar && h.atTStar.t !== PRODUCTION_T) {
        kpiBody.push([v.variant, `${half} (t*)`, ...kpiCells(h.atTStar), fmt(h.promptTokensPerRow, 1), fmt(h.wallMsPerRow, 1)]);
      }
    }
  }
  lines.push(
    ...table(["Variant", "Half", ...KPI_HEADER, "Prompt tokens per row", "Wall ms per row"], kpiBody),
    "",
    "## Reliability (accuracy per confidence level, unweighted)",
    "",
  );
  const relBody: string[][] = [];
  for (const v of variants) {
    for (const half of HALVES) {
      const h = v.halves[half];
      if (!h) continue;
      relBody.push([
        v.variant,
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
        ["bank", h.splits.provider],
        ["kind", h.splits.kind],
        ["category source", h.splits.categorySource],
      ] as const) {
        for (const [name, k] of Object.entries(groups)) {
          splitBody.push([v.variant, half, `${by}: ${name}`, ...kpiCells(k)]);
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
        v.variant,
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
    `## Comparison against ${c.baseline}`,
    "",
    "Each side at its own tune t*. Results are paired by row id and repeat; a result present on one side only is dropped. This table uses the paired results only, so its cost, Brier and silent error rate can differ from the KPI table above; the Pairs column gives the paired results, the distinct gold rows and the dropped results per variant.",
    "Cost difference is variant minus baseline (negative is better). The paired bootstrap 95% interval resamples gold rows, not repeats: each row's cost is averaged over the repeats both sides have, and the row keeps its category-balanced weight. McNemar is a cross-check on per-row correctness, the majority over the common repeats (a tie counts as wrong).",
    "A variant wins when cost and Brier are both lower, the silent error rate is not higher, and the interval lies below zero. The spec's \"if the two headlines disagree, cost decides\" is reported as information only: a win needs both.",
    "",
  );
  if (c.comparisons.length === 0) {
    lines.push("No other variant in the inputs.", "");
  } else {
    lines.push(
      ...table(
        [
          "Variant",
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
          x.variant,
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
          x.headlinesDisagree ? "yes (cost decides)" : "no",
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
