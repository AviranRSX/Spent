import "server-only";

import { aggregateSamples, type SampledAnswer } from "@/lib/categorization-eval/consistency";
import { groupOf, mulberry32 } from "@/lib/categorization-eval/metrics";
import type { RunConfig } from "@/lib/categorization-eval/resource-guard";
import { retrieveExamples, type RetrievalPoolRow } from "@/lib/categorization-eval/retrieval";
import type { RowResult } from "@/lib/categorization-eval/types";
import { renderTransactionLine, type RenderOptions } from "../ai/prompt-render";
import type { PromptVariant } from "../ai/prompt-variants";
import type { PromptVariantOptions } from "../ai/prompts";
import type {
  AIProvider,
  CategorizationPromptObservation,
  CategoryForCategorization,
  CategoryMapping,
  TransactionForCategorization,
} from "../ai/types";
import { getAllCategories } from "../db/queries/categories";
import type { GoldRow } from "./gold-set";
import { loadTripVersions, scoringLabel } from "./trip-versions";

type Half = "tune" | "test";
type Kind = "expense" | "income";

const KINDS: Kind[] = ["expense", "income"];

const INSTITUTIONS: Record<string, string> = {
  hapoalim_bank_account: "Hapoalim",
  leumi_bank_account: "Leumi",
  max_bill: "Max",
  isracard_bill: "Isracard",
  cal_bill: "CAL",
};

export interface RunVariantOptions {
  provider: AIProvider;
  variant: PromptVariant;
  rows: GoldRow[];
  half: Map<number, Half>;
  halves: Half[];
  workspaceId: number;
  repeat: number;
  seed: number;
  config: RunConfig;
  examplePool: GoldRow[];
  guard: { check(): string[] };
  onPrompt?: (p: CategorizationPromptObservation & { batchIndex: number }) => void;
  /** Trip version name to everyday name; defaults to `loadTripVersions(workspaceId)`. */
  tripVersions?: Map<string, string>;
}

/** Same fields production sends, plus the structured fields the variants may render. */
function toTransaction(row: GoldRow): TransactionForCategorization {
  return {
    description: row.description,
    amount: row.chargedAmount,
    currency: row.currency,
    memo: row.memo,
    signedAmount: row.chargedAmount,
    date: row.date,
    source: { kind: row.source === "card" ? "card" : "bank", institution: INSTITUTIONS[row.provider] ?? row.provider },
    details: row.details,
  };
}

// Example lines must not carry the "N: " batch index of the rendered line.
function exampleLine(row: GoldRow, render: RenderOptions): string {
  return renderTransactionLine(toTransaction(row), 0, render).replace(/^\d+: /, "");
}

function seededShuffle<T>(items: T[], rand: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * Production's list for the kind (`getAllCategories(workspaceId, kind)` as
 * name and description). V8 appends the other kind's signed leaves. Trip
 * versions are left out for every variant. V4 overrides append text to a
 * category's description; the DB is not written.
 */
function categoryList(
  workspaceId: number,
  kind: Kind,
  variant: Pick<PromptVariant, "crossKindSigned" | "categoryDescriptionOverrides">,
  tripVersions: Map<string, string>
): CategoryForCategorization[] {
  const list = getAllCategories(workspaceId, kind).map((c) => ({ name: c.name, description: c.description }));
  if (variant.crossKindSigned) {
    const other = getAllCategories(workspaceId, kind === "expense" ? "income" : "expense");
    const parents = new Set(other.map((c) => c.parentId).filter((id): id is number => id !== null));
    for (const c of other) {
      if (c.signed && !parents.has(c.id)) list.push({ name: c.name, description: c.description });
    }
  }
  const visible = list.filter((c) => !tripVersions.has(c.name));
  const overrides = variant.categoryDescriptionOverrides;
  if (!overrides) return visible;
  return visible.map((c) => {
    if (!Object.prototype.hasOwnProperty.call(overrides, c.name)) return c;
    const extra = overrides[c.name];
    return { ...c, description: c.description ? `${c.description} ${extra}` : extra };
  });
}

/**
 * Every distinct name the AI can choose under any V4 combination: the expense
 * and income lists with V8's signed leaves, trip versions left out. Built
 * from `categoryList` so the V4 coverage check sees exactly what is sent.
 */
export function aiCategoryNames(workspaceId: number, tripVersions: Map<string, string>): string[] {
  const variant = { crossKindSigned: true, categoryDescriptionOverrides: null };
  const names = KINDS.flatMap((kind) => categoryList(workspaceId, kind, variant, tripVersions).map((c) => c.name));
  return [...new Set(names)];
}

interface Answer {
  predicted: string | null;
  /** Stated confidence when it is an integer 1..7, else null. */
  stated: number | null;
  invalid: boolean;
}

function validConfidence(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 7 ? value : null;
}

/**
 * Maps answers to batch positions by `index`. The first answer for an index
 * wins; later duplicates, non-integer and out-of-range indices are ignored. A
 * position with no answer is invalid (predicted null). A name not in the list
 * sent is invalid but kept as `predicted` for diagnostics.
 */
function interpretAnswers(mappings: CategoryMapping[], size: number, allowed: Set<string>): Answer[] {
  const first = new Map<number, CategoryMapping>();
  for (const m of Array.isArray(mappings) ? mappings : []) {
    if (!m || !Number.isInteger(m.index) || m.index < 0 || m.index >= size) continue;
    if (!first.has(m.index)) first.set(m.index, m);
  }
  return Array.from({ length: size }, (_, i) => {
    const m = first.get(i);
    if (!m || typeof m.categoryName !== "string") return { predicted: null, stated: null, invalid: true };
    if (!allowed.has(m.categoryName)) return { predicted: m.categoryName, stated: null, invalid: true };
    return { predicted: m.categoryName, stated: validConfidence(m.confidence), invalid: false };
  });
}

interface CallOutcome {
  mappings: CategoryMapping[] | null;
  error: string | null;
  promptTokens: number | null;
  outputTokens: number | null;
  durationMs: number;
}

/**
 * Ruling R19: the answer shares the context window with the prompt, so a call
 * is truncated when prompt plus output tokens reach num_ctx. A missing count
 * is 0; with neither count known the call is not flagged.
 */
export function isTruncated(promptTokens: number | null, outputTokens: number | null, numCtx: number): boolean {
  if (promptTokens === null && outputTokens === null) return false;
  return (promptTokens ?? 0) + (outputTokens ?? 0) >= numCtx;
}

async function callOnce(
  opts: RunVariantOptions,
  transactions: TransactionForCategorization[],
  categories: CategoryForCategorization[],
  variant: PromptVariantOptions,
  sampling: { temperature?: number; numCtx?: number; seed?: number },
  batchIndex: number
): Promise<CallOutcome> {
  let promptTokens: number | null = null;
  let outputTokens: number | null = null;
  let reported: number | null = null;
  const started = Date.now();
  try {
    const mappings = await opts.provider.categorize(transactions, categories, {
      pastCorrections: [],
      matchingHistory: [],
      sampling,
      variant,
      onUsage: (usage) => {
        promptTokens = usage.promptTokens;
        outputTokens = usage.outputTokens ?? null;
        reported = usage.durationMs;
      },
      onPrompt: (observation) => {
        try {
          opts.onPrompt?.({ ...observation, batchIndex });
        } catch {
          // An observer must never break the run.
        }
      },
    });
    return { mappings, error: null, promptTokens, outputTokens, durationMs: reported ?? Date.now() - started };
  } catch (error) {
    return {
      mappings: null,
      error: error instanceof Error ? error.message : String(error),
      promptTokens,
      outputTokens,
      durationMs: reported ?? Date.now() - started,
    };
  }
}

interface Scored {
  predicted: string | null;
  confidence: number;
  agreement: number | null;
  statedConfidence: number | null;
  invalid: boolean;
  error: string | null;
}

const INVALID: Omit<Scored, "error"> = {
  predicted: null,
  confidence: 1,
  agreement: null,
  statedConfidence: null,
  invalid: true,
};

/**
 * Runs one variant over the rows of the requested halves and scores every
 * row. Rows are split by natural kind (expense first, then income), sorted by
 * id, shuffled with one seeded PRNG and chunked by `config.batchSize`, so
 * every variant with the same seed sees the same batches. `batchIndex` runs
 * across the whole run. Rows whose half is unknown or not requested are
 * skipped. `promptTokens`, `outputTokens` and `durationMs` are per batch
 * (shared by its rows; for V6 the max tokens and the summed time over samples).
 */
export async function runVariant(opts: RunVariantOptions): Promise<RowResult[]> {
  const { variant, config } = opts;
  const selected = opts.rows
    .filter((r) => {
      const h = opts.half.get(r.id);
      return h !== undefined && opts.halves.includes(h);
    })
    .sort((a, b) => a.id - b.id);

  const tripVersions = opts.tripVersions ?? loadTripVersions(opts.workspaceId);
  const scoreLabel = (label: string) => scoringLabel(label, tripVersions);

  // Category groups (rare pooling) from scored gold counts within each half.
  const goldCounts = new Map<Half, Map<string, number>>([
    ["tune", new Map()],
    ["test", new Map()],
  ]);
  for (const r of opts.rows) {
    const h = opts.half.get(r.id);
    if (!h) continue;
    const counts = goldCounts.get(h) as Map<string, number>;
    const label = scoreLabel(r.gold);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }

  // V5 examples come from the tune half only, and from rows of the same natural kind.
  const exampleK = variant.examples?.k ?? 0;
  const pools = new Map<Kind, RetrievalPoolRow[]>();
  if (exampleK > 0) {
    for (const kind of KINDS) {
      pools.set(
        kind,
        opts.examplePool
          .filter((r) => opts.half.get(r.id) === "tune" && r.naturalKind === kind)
          .map((r) => ({
            id: r.id,
            line: exampleLine(r, variant.render),
            normalizedDescription: r.normalizedDescription,
            gold: r.gold,
          }))
      );
    }
  }

  const rand = mulberry32(opts.seed);
  const results: RowResult[] = [];
  let batchIndex = 0;

  for (const kind of KINDS) {
    const kindRows = seededShuffle(
      selected.filter((r) => r.naturalKind === kind),
      rand
    );
    if (kindRows.length === 0) continue;
    const categories = categoryList(opts.workspaceId, kind, variant, tripVersions);
    const allowed = new Set(categories.map((c) => c.name));

    for (let start = 0; start < kindRows.length; start += config.batchSize) {
      const batch = kindRows.slice(start, start + config.batchSize);
      const transactions = batch.map(toTransaction);
      const variantOptions: PromptVariantOptions = {
        render: variant.render,
        confidenceRubric: variant.confidenceRubric,
      };
      if (exampleK > 0) {
        const pool = pools.get(kind) ?? [];
        variantOptions.examplesByIndex = new Map(
          batch.map((row, i) => [
            i,
            retrieveExamples(
              { id: row.id, line: exampleLine(row, variant.render), normalizedDescription: row.normalizedDescription },
              pool,
              exampleK
            ),
          ])
        );
      }

      let scored: Scored[];
      let promptTokens: number | null = null;
      let outputTokens: number | null = null;
      let truncated = false;
      let durationMs = 0;

      if (variant.samples && variant.samples.k >= 1) {
        const perRow: SampledAnswer[][] = batch.map(() => []);
        let lastError: string | null = null;
        let succeeded = 0;
        for (let s = 0; s < variant.samples.k; s++) {
          const outcome = await callOnce(
            opts,
            transactions,
            categories,
            variantOptions,
            // seed * 1000 + s keeps the sample seeds of different repeats apart.
            { numCtx: config.numCtx, temperature: variant.samples.temperature, seed: opts.seed * 1000 + s },
            batchIndex
          );
          durationMs += outcome.durationMs;
          if (outcome.promptTokens !== null) {
            promptTokens = Math.max(promptTokens ?? 0, outcome.promptTokens);
          }
          if (outcome.outputTokens !== null) {
            outputTokens = Math.max(outputTokens ?? 0, outcome.outputTokens);
          }
          truncated ||= isTruncated(outcome.promptTokens, outcome.outputTokens, config.numCtx);
          if (outcome.mappings === null) {
            lastError = outcome.error;
            perRow.forEach((answers) => answers.push({ categoryName: null, confidence: null }));
            continue;
          }
          succeeded += 1;
          interpretAnswers(outcome.mappings, batch.length, allowed).forEach((a, i) =>
            perRow[i].push(
              a.invalid ? { categoryName: null, confidence: null } : { categoryName: a.predicted, confidence: a.stated }
            )
          );
        }
        scored = perRow.map((answers) => {
          if (succeeded === 0) return { ...INVALID, error: lastError };
          const agg = aggregateSamples(answers);
          const invalid = agg.categoryName === null;
          return {
            predicted: agg.categoryName,
            confidence: invalid ? 1 : agg.confidence,
            agreement: agg.agreement,
            statedConfidence: agg.statedConfidence,
            invalid,
            error: null,
          };
        });
      } else {
        const outcome = await callOnce(
          opts,
          transactions,
          categories,
          variantOptions,
          { numCtx: config.numCtx },
          batchIndex
        );
        promptTokens = outcome.promptTokens;
        outputTokens = outcome.outputTokens;
        truncated = isTruncated(outcome.promptTokens, outcome.outputTokens, config.numCtx);
        durationMs = outcome.durationMs;
        if (outcome.mappings === null) {
          scored = batch.map(() => ({ ...INVALID, error: outcome.error }));
        } else {
          // A missing or out-of-range confidence on a valid answer counts as 1.
          scored = interpretAnswers(outcome.mappings, batch.length, allowed).map((a) => ({
            predicted: a.predicted,
            confidence: a.invalid ? 1 : (a.stated ?? 1),
            agreement: null,
            statedConfidence: null,
            invalid: a.invalid,
            error: null,
          }));
        }
      }

      const resourceLimited = opts.guard.check().length > 0;

      batch.forEach((row, i) => {
        const h = opts.half.get(row.id) as Half;
        const s = scored[i];
        const goldScored = scoreLabel(row.gold);
        results.push({
          rowId: row.id,
          variant: variant.id,
          repeat: opts.repeat,
          seed: opts.seed,
          half: h,
          provider: row.provider,
          naturalKind: row.naturalKind,
          categorySource: row.categorySource,
          normalizedDescription: row.normalizedDescription,
          group: groupOf(goldScored, goldCounts.get(h) as Map<string, number>),
          gold: row.gold,
          goldScored,
          source: row.source === "card" ? "card" : "bank",
          weight: row.weight ?? 1,
          predicted: s.predicted,
          predictedScored: s.predicted === null ? null : scoreLabel(s.predicted),
          confidence: s.confidence,
          agreement: s.agreement,
          statedConfidence: s.statedConfidence,
          correct: !s.invalid && s.predicted !== null && scoreLabel(s.predicted) === goldScored,
          invalid: s.invalid,
          error: s.error,
          batchIndex,
          truncated,
          resourceLimited,
          promptTokens,
          outputTokens,
          durationMs,
        });
      });
      batchIndex += 1;
    }
  }
  return results;
}
