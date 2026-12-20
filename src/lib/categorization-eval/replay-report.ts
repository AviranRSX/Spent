// Summary math, report.md and the read-only view for the full-pipeline replay
// (spec: "Full-pipeline replay (part 4)"). Pure: no database, no file system.
import { balancedWeights } from "./metrics";

export type ReplayRoute = "rule" | "memory" | "database" | "ai";

export const REPLAY_ROUTES: ReplayRoute[] = ["rule", "memory", "database", "ai"];

export interface ReplayRow {
  rowId: number;
  /** `YYYY-MM provider`: one import batch. */
  batch: string;
  route: ReplayRoute;
  /**
   * The deciding step's answer before review. AI rows: the AI's everyday
   * category, null when it gave none (failed batch, skipped or invalid answer).
   * Other routes: the stored category, trip mapping included.
   */
  predicted: string | null;
  /** The stored category after review; null only when the row has no true label and no answer. */
  finalCategory: string | null;
  confidence: number | null;
  reviewed: boolean;
  /** Gold rows: the final category equals the gold label exactly (trip mapping included). Null otherwise. */
  correct: boolean | null;
  /** Gold rows: equal once trip versions count as their everyday category. Null otherwise. */
  correctEveryday: boolean | null;
  /**
   * Every row with a true label (gold, or the stored category for non-gold
   * rows): the final category equals it on everyday terms. Null without one.
   */
  matchesTrueLabel: boolean | null;
  /** Gold rows: the deciding step's answer equals the gold label on everyday terms. Null otherwise. */
  predictedCorrect: boolean | null;
  gold: boolean;
  /** The gold label as stored (may be a trip version); null for non-gold rows. */
  goldLabel: string | null;
  /** The gold label scored against (a trip version counts as its everyday category). */
  goldScored: string | null;
  /**
   * Reviewed rows with a true label: whether it was applied (approved, or
   * written as a correction). False when the label could not be resolved to a
   * category or the decision was refused. Null when not reviewed or no label.
   */
  labelApplied: boolean | null;
  /** A wrong history-vote decision whose winning category held an unreviewed wrong row of an earlier batch. */
  propagated: boolean;
}

export interface RouteSummary {
  route: ReplayRoute;
  rows: number;
  /** Share of all replayed rows. */
  share: number;
  goldRows: number;
  /** Unweighted accuracy of the deciding step's answer on gold rows; null without gold rows. */
  accuracy: number | null;
}

export interface MonthReviews {
  month: string;
  rows: number;
  reviewed: number;
  goldRows: number;
  goldReviewed: number;
}

export interface ReplaySummary {
  rows: number;
  goldRows: number;
  lambda: number;
  routes: RouteSummary[];
  /** Weighted over gold rows: r = 1 when reviewed, lambda for an unreviewed wrong final category. */
  cost: number;
  reviewRate: number;
  silentErrorRate: number;
  /** Weighted final accuracy on everyday terms. */
  accuracy: number;
  reviewsByMonth: MonthReviews[];
  /** Unreviewed wrong rows, all and gold. */
  silentErrors: { rows: number; gold: number };
  /** Silent errors decided by a history vote that an earlier unreviewed wrong row fed. */
  propagated: { rows: number; gold: number };
  /** Reviewed rows whose true label could not be applied. */
  labelNotApplied: number;
}

const monthOf = (batch: string) => batch.slice(0, 7);
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function rowCost(r: ReplayRow, lambda: number): number {
  if (r.reviewed) return 1;
  return r.correctEveryday ? 0 : lambda;
}

/**
 * Share and accuracy per route over all rows; cost, review rate and silent
 * error rate on gold rows with `weights` (one per row, in order; non-gold
 * entries are ignored), in v1's unit (r = 1). With category-balanced weights
 * and every row decided by the AI under a global t, this equals v1's
 * summarize() cost for the same answers.
 */
export function summarizeReplay(rows: ReplayRow[], weights: number[], lambda: number): ReplaySummary {
  if (rows.length !== weights.length) {
    throw new Error(`weights length ${weights.length} does not match rows length ${rows.length}`);
  }
  const goldIdx = rows.map((r, i) => (r.gold ? i : -1)).filter((i) => i >= 0);
  let den = 0;
  let cost = 0;
  let reviewed = 0;
  let silent = 0;
  let correct = 0;
  for (const i of goldIdx) {
    const r = rows[i];
    const w = weights[i];
    den += w;
    cost += w * rowCost(r, lambda);
    if (r.reviewed) reviewed += w;
    else if (!r.correctEveryday) silent += w;
    if (r.correctEveryday) correct += w;
  }

  const routes = REPLAY_ROUTES.map((route): RouteSummary => {
    const of = rows.filter((r) => r.route === route);
    const gold = of.filter((r) => r.gold);
    return {
      route,
      rows: of.length,
      share: rows.length ? of.length / rows.length : 0,
      goldRows: gold.length,
      accuracy: gold.length ? gold.filter((r) => r.predictedCorrect).length / gold.length : null,
    };
  });

  const months = new Map<string, MonthReviews>();
  for (const r of rows) {
    const month = monthOf(r.batch);
    const m = months.get(month) ?? { month, rows: 0, reviewed: 0, goldRows: 0, goldReviewed: 0 };
    m.rows += 1;
    if (r.reviewed) m.reviewed += 1;
    if (r.gold) {
      m.goldRows += 1;
      if (r.reviewed) m.goldReviewed += 1;
    }
    months.set(month, m);
  }

  // Rows with no true label are not counted as errors.
  const isSilent = (r: ReplayRow) => !r.reviewed && r.matchesTrueLabel === false;
  const silentAll = rows.filter((r) => r.gold && !r.reviewed && r.correctEveryday === false);
  return {
    rows: rows.length,
    goldRows: goldIdx.length,
    lambda,
    routes,
    cost: cost / den,
    reviewRate: reviewed / den,
    silentErrorRate: silent / den,
    accuracy: correct / den,
    reviewsByMonth: [...months.values()].sort((a, b) => cmp(a.month, b.month)),
    silentErrors: { rows: rows.filter(isSilent).length, gold: silentAll.length },
    propagated: {
      rows: rows.filter((r) => r.propagated && !r.reviewed).length,
      gold: rows.filter((r) => r.gold && r.propagated && !r.reviewed).length,
    },
    labelNotApplied: rows.filter((r) => r.labelApplied === false).length,
  };
}

/** Category-balanced weights (v1, by scored gold label, rare pooled) aligned with `rows`; 0 for non-gold rows. */
export function replayWeights(rows: ReplayRow[]): number[] {
  const gold = rows.filter((r) => r.gold);
  const w = balancedWeights(gold.map((r) => ({ gold: r.goldLabel ?? "", goldScored: r.goldScored ?? undefined })));
  let next = 0;
  return rows.map((r) => (r.gold ? w[next++] : 0));
}

// ---------- report ----------

export const REPLAY_LAMBDA = 10;
export const REPLAY_LAMBDAS = [3, 10, 30];

export interface ScopeKpis {
  /** Summary at lambda 10 with category-balanced weights. */
  balanced: ReplaySummary;
  /** The same rows with equal weights. */
  unweighted: { cost: number; reviewRate: number; silentErrorRate: number; accuracy: number };
  /** Category-balanced cost per lambda. */
  costByLambda: Record<string, number>;
}

export type Scope = "all" | "tune" | "test";

export interface ReplayRepeatReport {
  repeat: number;
  scopes: Partial<Record<Scope, ScopeKpis>>;
}

/** KPIs per scope: every row, then the gold rows of each split half (non-gold rows stay in every scope's route shares). */
export function replayKpis(rows: ReplayRow[], halfOf: (rowId: number) => "tune" | "test" | null): ReplayRepeatReport["scopes"] {
  const scopes: ReplayRepeatReport["scopes"] = {};
  const subsets: Array<[Scope, ReplayRow[]]> = [
    ["all", rows],
    ["tune", rows.filter((r) => !r.gold || halfOf(r.rowId) === "tune")],
    ["test", rows.filter((r) => !r.gold || halfOf(r.rowId) === "test")],
  ];
  for (const [scope, subset] of subsets) {
    if (!subset.some((r) => r.gold)) continue;
    const weights = replayWeights(subset);
    const flat = subset.map((r) => (r.gold ? 1 : 0));
    const u = summarizeReplay(subset, flat, REPLAY_LAMBDA);
    scopes[scope] = {
      balanced: summarizeReplay(subset, weights, REPLAY_LAMBDA),
      unweighted: { cost: u.cost, reviewRate: u.reviewRate, silentErrorRate: u.silentErrorRate, accuracy: u.accuracy },
      costByLambda: Object.fromEntries(
        REPLAY_LAMBDAS.map((l) => [String(l), summarizeReplay(subset, weights, l).cost])
      ),
    };
  }
  return scopes;
}

export interface ReplayReportMeta {
  runId: string;
  variant: string;
  policy: string;
  provider: string;
  model: string;
  workspace: string;
  repeats: number;
  excluded: number;
  goldRows: number;
  /** Gold rows with no replay row (a detected transfer, or excluded). */
  goldMissing: number;
  warnings: string[];
}

const fmt = (x: number | null | undefined, digits = 3) =>
  x === null || x === undefined || !Number.isFinite(x) ? "n/a" : x.toFixed(digits);
const pct = (x: number | null | undefined) => (x === null || x === undefined || !Number.isFinite(x) ? "n/a" : `${(100 * x).toFixed(1)}%`);

export function renderReplayReport(meta: ReplayReportMeta, repeats: ReplayRepeatReport[]): string {
  const lines = [
    `# Categorization replay ${meta.runId}`,
    "",
    `Workspace ${meta.workspace}. Variant ${meta.variant}, review policy ${meta.policy}. Provider ${meta.provider}, model ${meta.model}. Repeats: ${meta.repeats}.`,
    `Gold rows: ${meta.goldRows} (${meta.goldMissing} without a replay row). Excluded rows: ${meta.excluded}.`,
    "",
    `KPIs are on gold rows: cost = review rate + lambda x silent error rate (r = 1, lambda = ${REPLAY_LAMBDA}), category-balanced by scored gold label with categories under 5 rows pooled, as v1. A reviewed row costs 1 whatever its answer. A silent error is an unreviewed row whose final category is wrong on everyday terms.`,
    "",
  ];
  if (meta.warnings.length > 0) lines.push("## Warnings", "", ...meta.warnings.map((w) => `- ${w}`), "");

  lines.push(
    "## KPIs",
    "",
    "| Repeat | Scope | Gold rows | Cost | Review rate | Silent error rate | Final accuracy | Cost (unweighted) | Cost at lambda 3 | Cost at lambda 30 |",
    "|---|---|---|---|---|---|---|---|---|---|"
  );
  for (const rep of repeats) {
    for (const [scope, k] of Object.entries(rep.scopes) as Array<[Scope, ScopeKpis]>) {
      const b = k.balanced;
      lines.push(
        `| ${rep.repeat} | ${scope} | ${b.goldRows} | ${fmt(b.cost)} | ${fmt(b.reviewRate)} | ${fmt(b.silentErrorRate)} | ${fmt(b.accuracy)} | ${fmt(k.unweighted.cost)} | ${fmt(k.costByLambda["3"])} | ${fmt(k.costByLambda["30"])} |`
      );
    }
  }
  lines.push(
    "",
    "Scopes tune and test hold the gold rows of that split half; a per-category policy fitted on tune is fairly judged on test only.",
    "",
    "## Deciding step",
    "",
    "Share of all replayed rows; accuracy of the step's own answer (before review) on gold rows, unweighted.",
    "",
    "| Repeat | Step | Rows | Share | Gold rows | Accuracy |",
    "|---|---|---|---|---|---|"
  );
  const stepName: Record<ReplayRoute, string> = { rule: "rule", memory: "merchant memory", database: "history vote", ai: "AI" };
  for (const rep of repeats) {
    const all = rep.scopes.all?.balanced;
    for (const r of all?.routes ?? []) {
      lines.push(`| ${rep.repeat} | ${stepName[r.route]} | ${r.rows} | ${pct(r.share)} | ${r.goldRows} | ${fmt(r.accuracy)} |`);
    }
  }

  lines.push(
    "",
    "## Silent errors and review writes",
    "",
    "| Repeat | Silent errors (all rows) | Silent errors (gold) | Propagated (all rows) | Propagated (gold) | Reviewed rows whose label was not applied |",
    "|---|---|---|---|---|---|"
  );
  for (const rep of repeats) {
    const s = rep.scopes.all?.balanced;
    if (!s) continue;
    lines.push(
      `| ${rep.repeat} | ${s.silentErrors.rows} | ${s.silentErrors.gold} | ${s.propagated.rows} | ${s.propagated.gold} | ${s.labelNotApplied} |`
    );
  }
  lines.push(
    "",
    "Propagated: a wrong history-vote decision whose winning category held an unreviewed wrong row of an earlier batch. Silent errors on non-gold rows are judged against the stored category, the best label available, and are not scored.",
    "A label not applied: the true label named no category of the workspace, or the decision was refused (a cross-kind move into an unsigned category). The row keeps the pipeline's answer and still counts as reviewed.",
    "",
    "## Reviews per month",
    "",
    "| Repeat | Month | Rows | Reviewed | Review share | Gold rows | Gold reviewed |",
    "|---|---|---|---|---|---|---|"
  );
  for (const rep of repeats) {
    for (const m of rep.scopes.all?.balanced.reviewsByMonth ?? []) {
      lines.push(
        `| ${rep.repeat} | ${m.month} | ${m.rows} | ${m.reviewed} | ${pct(m.rows ? m.reviewed / m.rows : null)} | ${m.goldRows} | ${m.goldReviewed} |`
      );
    }
  }

  lines.push(
    "",
    "## Notes",
    "",
    "- Leumi file details (the export's extra columns) are not available in the replay: the pipeline reads stored rows only, so a variant that renders details sees the stored memo alone.",
    "- Batches are provider by calendar month, in month then provider order. A later provider's batch of a month sees the earlier providers' rows of the same month in its history and memory.",
    "- Non-gold rows (card rows outside the sample) take their stored category as the true label when reviewed. They feed later batches but are not scored.",
    "- Rows whose detected kind is a transfer get no categorization decision and have no replay row.",
    ""
  );
  return lines.join("\n");
}

// ---------- read-only view ----------

export interface ReplayViewRow extends ReplayRow {
  date: string;
  provider: string;
  description: string;
  /** Repeat number when the replay ran more than once. */
  repeat?: number;
}

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ESCAPES[c]);
}

const yesNo = (v: boolean | null) => (v === null ? "" : v ? "yes" : "no");

/**
 * A single static page: rows rendered server-side with every value escaped,
 * a strict CSP (no network), and a small inline script that only toggles row
 * visibility for the route and wrong-and-unreviewed filters.
 */
export function renderReplayView({ title, rows }: { title: string; rows: ReplayViewRow[] }): string {
  const withRepeat = rows.some((r) => r.repeat !== undefined && r.repeat !== 1);
  const body = rows
    .map((r) => {
      // Non-gold rows are judged against their stored category, marked as such.
      const wrongUnreviewed = !r.reviewed && r.matchesTrueLabel === false;
      const cls = r.matchesTrueLabel === null ? "" : r.matchesTrueLabel ? "ok" : "bad";
      const correct = r.gold ? yesNo(r.correctEveryday) : r.matchesTrueLabel === null ? "" : `${yesNo(r.matchesTrueLabel)} (stored)`;
      const cells = [
        ...(withRepeat ? [r.repeat ?? 1] : []),
        r.date,
        r.provider,
        r.description,
        r.route,
        r.predicted ?? "",
        r.finalCategory ?? "",
        r.goldLabel ?? "",
        r.confidence ?? "",
        yesNo(r.reviewed),
        correct,
      ];
      return `<tr class="${cls}" data-route="${escapeHtml(r.route)}" data-wu="${wrongUnreviewed ? 1 : 0}">${cells
        .map((c) => `<td>${escapeHtml(c)}</td>`)
        .join("")}</tr>`;
    })
    .join("\n");
  const headers = [
    ...(withRepeat ? ["Repeat"] : []),
    "Date",
    "Provider",
    "Description",
    "Route",
    "Step answer",
    "Final category",
    "Gold",
    "Confidence",
    "Reviewed",
    "Correct",
  ];
  const options = REPLAY_ROUTES.map((r) => `<option value="${r}">${r}</option>`).join("");
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
body { font: 14px/1.4 system-ui, sans-serif; margin: 24px; color: #1f2328; background: #fff; }
h1 { font-size: 18px; margin: 0 0 12px; }
.bar { display: flex; gap: 16px; align-items: center; margin-bottom: 12px; }
table { border-collapse: collapse; width: 100%; }
th, td { text-align: start; padding: 4px 8px; border-bottom: 1px solid #e5e7eb; vertical-align: top; }
th { position: sticky; top: 0; background: #f6f8fa; }
td:nth-child(${withRepeat ? 4 : 3}) { unicode-bidi: plaintext; }
tr.bad td { background: #fff1f0; }
tr.ok td:last-child { color: #1a7f37; }
tr.bad td:last-child { color: #cf222e; font-weight: 600; }
#count { color: #57606a; }
</style>
</head>
<body>
<h1>${escapeHtml(title)}</h1>
<div class="bar">
<label>Route <select id="route"><option value="">all</option>${options}</select></label>
<label><input type="checkbox" id="wu"> Wrong and unreviewed only</label>
<span id="count"></span>
</div>
<table>
<thead><tr>${headers.map((h) => `<th>${h}</th>`).join("")}</tr></thead>
<tbody id="rows">
${body}
</tbody>
</table>
<script>
(function () {
  var route = document.getElementById("route");
  var wu = document.getElementById("wu");
  var count = document.getElementById("count");
  var rows = document.getElementById("rows").rows;
  function apply() {
    var shown = 0;
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      var show = (!route.value || r.getAttribute("data-route") === route.value) &&
        (!wu.checked || r.getAttribute("data-wu") === "1");
      r.style.display = show ? "" : "none";
      if (show) shown++;
    }
    count.textContent = shown + " of " + rows.length + " rows";
  }
  route.addEventListener("change", apply);
  wu.addEventListener("change", apply);
  apply();
})();
</script>
</body>
</html>
`;
}
