import "server-only";

import { createAIProvider } from "@/server/ai/factory";
import { ensureOllamaRunning } from "@/server/ai/ollama-manager";
import { getAllCategories } from "@/server/db/queries/categories";
import { getRecentCorrections } from "@/server/db/queries/category-corrections";
import { getAppSettings } from "@/server/db/queries/settings";
import {
  batchSetNeedsReview,
  batchUpdateCategories,
  batchUpdateCategoriesWithKind,
  getCategorizedDescriptionCounts,
  getTransactionsForCategorization,
  getUncategorizedIdsByKind,
  setTransactionKind,
} from "@/server/db/queries/transactions";
import { listRules } from "@/server/db/queries/categorization-rules";
import {
  incrementMerchantHits,
  lookupMerchantCategoriesBulk,
  normalizeMerchant,
} from "@/server/lib/merchant-memory";
import {
  buildDescriptionHistory,
  planDescriptionHistoryRoutes,
  type DescriptionCategoryHistory,
} from "@/server/sync/description-history";
import { loadTripVersionIndex } from "@/server/lib/trip-version-index";
import {
  everydayCorrections,
  mapToTripVersions,
} from "@/server/lib/trip-version-mapping";
import { promptSource } from "@/server/ai/prompt-render";
import type { PromptVariant } from "@/server/ai/prompt-variants";
import type {
  AIProvider,
  CategorizationOptions,
  CategoryMapping,
  MatchingDescriptionHistory,
  TransactionForCategorization,
} from "@/server/ai/types";
import { LOW_CONFIDENCE_MAX } from "@/lib/transaction-review-filter";
import { amountKey, ruleMatches, type CategorizationRule } from "@/lib/categorization-rules";
import { kindForCategory } from "@/lib/category-kind";
import type { AppSettings } from "@/lib/types";

export type CategorizationEventSender = (
  event: string,
  data: Record<string, unknown>
) => void;

export function friendlyAIError(
  err: unknown,
  settings: Pick<AppSettings, "aiProvider" | "ollamaModel">
): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (settings.aiProvider === "openai") {
    if (/\((401|403)\)/.test(msg)) {
      return "OpenAI API request was rejected. Check your API key in settings.";
    }
    if (/\(429\)/.test(msg)) {
      return "OpenAI rate limit or quota reached. Check your OpenAI plan and billing.";
    }
    if (/fetch failed|ENOTFOUND|ECONNREFUSED/i.test(msg)) {
      return "Could not reach the OpenAI API. Check your internet connection.";
    }
    return `AI categorization failed: ${msg}`;
  }
  if (settings.aiProvider === "claude") {
    if (/api[_-]?key|401|403|authentication/i.test(msg)) {
      return "Claude API request was rejected. Check your API key in settings.";
    }
    return `AI categorization failed: ${msg}`;
  }
  const modelName = settings.ollamaModel;
  if (/model.*not found|pull.*model|404/i.test(msg)) {
    return `Ollama model "${modelName}" is not installed. Run: ollama pull ${modelName}`;
  }
  if (/ECONNREFUSED|fetch failed/i.test(msg)) {
    return "Ollama is not reachable. Make sure it's installed and that no firewall is blocking port 11434.";
  }
  return `AI categorization failed: ${msg}`;
}

const NOOP_SEND: CategorizationEventSender = () => {};

export type CategorizationDecisionReason =
  | "rule-hit"
  | "memory-hit"
  | "majority-vote"
  | "below-threshold"
  | "tied-vote"
  | "no-history";

export type CategorizationDiagnosticEvent =
  | {
      type: "decision";
      transactionId: number;
      description: string;
      normalizedDescription: string;
      kind: "expense" | "income";
      historicalMatchCount: number;
      history: Array<{ category: string; count: number }>;
      route: "rule" | "memory" | "database" | "ai";
      reason: CategorizationDecisionReason;
      selectedCategory: string | null;
    }
  | {
      type: "ai-batch";
      kind: "expense" | "income";
      transactionIds: number[];
      systemPrompt: string;
      userPrompt: string;
      mappings: CategoryMapping[];
      updates: Array<{
        id: number;
        categoryId: number;
        aiConfidence: number | null;
        needsReview: boolean;
      }>;
      error: string | null;
    };

export type CategorizationDiagnosticSink = (
  event: CategorizationDiagnosticEvent
) => void;

function toDiagnosticHistory(
  history: DescriptionCategoryHistory | null
): Array<{ category: string; count: number }> {
  return (
    history?.categories.map((category) => ({
      category: category.categoryName,
      count: category.count,
    })) ?? []
  );
}

/**
 * Benchmark-only switches, used by the full-pipeline replay. Production calls
 * pass none and keep today's behaviour: the configured provider, the
 * production prompt, and review at `LOW_CONFIDENCE_MAX`.
 */
export interface CategorizationRunOptions {
  /** Used as is, instead of `createAIProvider()`; Ollama is not started for it. */
  aiProvider?: AIProvider;
  /** Rendered the way the benchmark runner renders it. No examples or samples. */
  promptVariant?: PromptVariant;
  /** Decides `needsReview` for AI rows with a confidence. Other routes keep theirs. */
  reviewPolicy?: (categoryName: string, confidence: number | null) => boolean;
}

function buildBatchMatchingHistory(
  batch: Array<{
    transaction: { description: string };
    normalizedDescription: string;
    history: {
      total: number;
      categories: Array<{ categoryName: string; count: number }>;
    } | null;
  }>
): MatchingDescriptionHistory[] {
  const unique = new Map<string, MatchingDescriptionHistory>();
  for (const item of batch) {
    if (!item.history || unique.has(item.normalizedDescription)) continue;
    unique.set(item.normalizedDescription, {
      normalizedDescription: item.normalizedDescription,
      displayDescription: item.transaction.description,
      total: item.history.total,
      categories: item.history.categories.map((category) => ({
        categoryName: category.categoryName,
        count: category.count,
      })),
    });
  }
  return Array.from(unique.values());
}

export async function categorizeWorkspaceTransactions(
  workspaceId: number,
  workspaceName: string,
  send: CategorizationEventSender = NOOP_SEND,
  diagnosticSink?: CategorizationDiagnosticSink,
  options: CategorizationRunOptions = {}
): Promise<{ categorized: number; aiWarning: string | null }> {
  const { promptVariant, reviewPolicy } = options;
  if (promptVariant?.examples || promptVariant?.samples) {
    throw new Error(
      `Prompt variant ${promptVariant.id} needs examples or samples, which the pipeline does not support`
    );
  }
  const settings = getAppSettings(workspaceId);
  let categorized = 0;
  let aiWarning: string | null = null;
  let aiProvider: ReturnType<typeof createAIProvider> | undefined;
  let ollamaReady: boolean | undefined;

  async function getReadyAIProvider() {
    if (options.aiProvider) return options.aiProvider;
    if (aiProvider === undefined) {
      aiProvider = createAIProvider();
      if (!aiProvider) {
        aiWarning =
          "AI provider not connected - new transactions weren't auto-categorized.";
        return null;
      }
    }

    if (settings.aiProvider === "ollama" && ollamaReady === false) {
      return null;
    }

    if (settings.aiProvider === "ollama" && ollamaReady === undefined) {
      send("stage", {
        workspaceId,
        workspaceName,
        stage: "ollama-start",
      });
      const ollamaResult = await ensureOllamaRunning(settings.ollamaUrl);
      ollamaReady = ollamaResult.ok;
      if (!ollamaResult.ok) {
        aiWarning = ollamaResult.error ?? "Ollama is not reachable";
        console.error("[sync]", aiWarning);
        return null;
      }
    }

    return aiProvider;
  }

  send("stage", {
    workspaceId,
    workspaceName,
    stage: "categorizing",
  });

  const kinds: Array<"expense" | "income"> = ["expense", "income"];
  const batchSize = 50;

  const categoriesById = new Map(
    getAllCategories(workspaceId).map((category) => [category.id, category])
  );
  // Trip versions: the AI never sees them, every route's result is mapped to
  // them for trip members, and the history vote counts them as everyday.
  const tripIndex = loadTripVersionIndex(workspaceId);
  const rulesByKey = new Map<string, CategorizationRule[]>();
  for (const rule of listRules(workspaceId)) {
    const key = `${rule.merchantKey}\u0000${amountKey(rule.amount)}`;
    const list = rulesByKey.get(key) ?? [];
    list.push(rule);
    rulesByKey.set(key, list);
  }
  // A category of the other kind is only usable when it is signed.
  const usableFor = (kind: "expense" | "income", categoryId: number) => {
    const category = categoriesById.get(categoryId);
    if (!category) return null;
    return category.kind === kind || category.signed ? category : null;
  };

  for (const kind of kinds) {
    const uncategorizedIds = getUncategorizedIdsByKind(workspaceId, kind);
    if (uncategorizedIds.length === 0) continue;

    const categories = getAllCategories(workspaceId, kind);
    if (categories.length === 0) continue;
    const aiCategories = categories.filter((c) => !tripIndex.versionOf.has(c.id));
    if (promptVariant?.crossKindSigned) {
      // As the benchmark runner: the other kind's signed leaves, trip versions left out.
      const other = getAllCategories(workspaceId, kind === "expense" ? "income" : "expense");
      const parents = new Set(other.map((c) => c.parentId).filter((id) => id !== null));
      for (const c of other) {
        if (c.signed && !parents.has(c.id) && !tripIndex.versionOf.has(c.id)) {
          aiCategories.push(c);
        }
      }
    }
    const overrides = promptVariant?.categoryDescriptionOverrides ?? null;
    const categoryInput = aiCategories.map((c) => {
      const extra =
        overrides && Object.prototype.hasOwnProperty.call(overrides, c.name)
          ? overrides[c.name]
          : null;
      return {
        name: c.name,
        description:
          extra === null ? c.description : c.description ? `${c.description} ${extra}` : extra,
      };
    });
    const variantOptions: CategorizationOptions["variant"] = promptVariant
      ? { render: promptVariant.render, confidenceRubric: promptVariant.confidenceRubric }
      : undefined;
    const pastCorrections = everydayCorrections(
      getRecentCorrections(workspaceId, kind),
      tripIndex,
      categories
    );

    const fetchedTxns = getTransactionsForCategorization(
      workspaceId,
      uncategorizedIds
    );

    // Rules first: exact description and amount, chosen by the user. Hits
    // skip memory, history and AI, and teach memory nothing.
    let ruleUpdates: {
      id: number;
      categoryId: number;
      kind: "expense" | "income" | "transfer";
    }[] = [];
    const ruleHits: Array<{
      transaction: (typeof fetchedTxns)[number];
      normalizedDescription: string;
    }> = [];
    const allTxns: typeof fetchedTxns = [];
    for (const txn of fetchedTxns) {
      const normalizedDescription = normalizeMerchant(txn.description);
      const candidates = normalizedDescription
        ? rulesByKey.get(
            `${normalizedDescription}\u0000${amountKey(txn.chargedAmount)}`
          )
        : undefined;
      const row = {
        merchantKey: normalizedDescription,
        chargedAmount: txn.chargedAmount,
        date: txn.date,
      };
      const rule = candidates?.find(
        (r) => ruleMatches(r, row) && usableFor(kind, r.categoryId)
      );
      const category = rule ? usableFor(kind, rule.categoryId) : null;
      if (rule && category) {
        ruleUpdates.push({
          id: txn.id,
          categoryId: category.id,
          kind: kindForCategory(kind, category.kind),
        });
        ruleHits.push({ transaction: txn, normalizedDescription });
      } else {
        allTxns.push(txn);
      }
    }
    ruleUpdates = mapToTripVersions(workspaceId, ruleUpdates, tripIndex);
    const ruleCategoryById = new Map(
      ruleUpdates.map((u) => [u.id, u.categoryId] as const)
    );
    if (ruleUpdates.length > 0) {
      batchUpdateCategoriesWithKind(workspaceId, ruleUpdates);
      categorized += ruleUpdates.length;
      send("stage", {
        workspaceId,
        workspaceName,
        stage: "rule-hit",
        count: ruleUpdates.length,
        kind,
      });
    }

    const historyByDescription = buildDescriptionHistory(
      getCategorizedDescriptionCounts(workspaceId, kind)
    );

    const memoryMap = lookupMerchantCategoriesBulk(
      workspaceId,
      allTxns.map((t) => t.description)
    );

    let memoryUpdates: { id: number; categoryId: number }[] = [];
    const memoryKindFlips: number[] = [];
    const memoryKeysHit: string[] = [];
    const memoryTransactionIds = new Set<number>();
    for (const txn of allTxns) {
      const memory = memoryMap.get(txn.description);
      const category = memory ? usableFor(kind, memory.categoryId) : null;
      if (memory && category && category.kind === memory.kind) {
        memoryUpdates.push({ id: txn.id, categoryId: memory.categoryId });
        if (category.kind !== kind) memoryKindFlips.push(txn.id);
        memoryKeysHit.push(normalizeMerchant(txn.description));
        memoryTransactionIds.add(txn.id);
      }
    }

    const routePlan = planDescriptionHistoryRoutes(
      allTxns,
      memoryTransactionIds,
      historyByDescription
    );

    memoryUpdates = mapToTripVersions(workspaceId, memoryUpdates, tripIndex);
    const memoryCategoryById = new Map(
      memoryUpdates.map((u) => [u.id, u.categoryId] as const)
    );
    if (memoryUpdates.length > 0) {
      batchUpdateCategories(workspaceId, memoryUpdates);
      // A signed category of the other kind takes the row with it.
      const otherKind = kind === "expense" ? "income" : "expense";
      for (const id of memoryKindFlips) {
        setTransactionKind(workspaceId, id, otherKind);
      }
      incrementMerchantHits(workspaceId, memoryKeysHit);
      categorized += memoryUpdates.length;
      send("stage", {
        workspaceId,
        workspaceName,
        stage: "memory-hit",
        count: memoryUpdates.length,
        kind,
      });
    }

    const databaseUpdates = mapToTripVersions(
      workspaceId,
      routePlan.databaseTransactions.map((item) => ({
        id: item.transaction.id,
        categoryId: item.decision.categoryId,
      })),
      tripIndex
    );
    const databaseCategoryById = new Map(
      databaseUpdates.map((u) => [u.id, u.categoryId] as const)
    );
    const categoryName = (id: number | undefined) =>
      id == null ? null : (categoriesById.get(id)?.name ?? null);
    if (databaseUpdates.length > 0) {
      batchUpdateCategories(workspaceId, databaseUpdates);
      categorized += databaseUpdates.length;
      send("stage", {
        workspaceId,
        workspaceName,
        stage: "history-hit",
        count: databaseUpdates.length,
        kind,
      });
    }

    if (diagnosticSink) {
      for (const hit of ruleHits) {
        const history =
          historyByDescription.get(hit.normalizedDescription) ?? null;
        diagnosticSink({
          type: "decision",
          transactionId: hit.transaction.id,
          description: hit.transaction.description,
          normalizedDescription: hit.normalizedDescription,
          kind,
          historicalMatchCount: history?.total ?? 0,
          history: toDiagnosticHistory(history),
          route: "rule",
          reason: "rule-hit",
          selectedCategory: categoryName(ruleCategoryById.get(hit.transaction.id)),
        });
      }
      for (const transaction of routePlan.memoryTransactions) {
        const normalizedDescription = normalizeMerchant(transaction.description);
        const history = historyByDescription.get(normalizedDescription) ?? null;
        diagnosticSink({
          type: "decision",
          transactionId: transaction.id,
          description: transaction.description,
          normalizedDescription,
          kind,
          historicalMatchCount: history?.total ?? 0,
          history: toDiagnosticHistory(history),
          route: "memory",
          reason: "memory-hit",
          selectedCategory: categoryName(memoryCategoryById.get(transaction.id)),
        });
      }
      for (const item of routePlan.databaseTransactions) {
        diagnosticSink({
          type: "decision",
          transactionId: item.transaction.id,
          description: item.transaction.description,
          normalizedDescription: item.normalizedDescription,
          kind,
          historicalMatchCount: item.history.total,
          history: toDiagnosticHistory(item.history),
          route: "database",
          reason: item.decision.reason,
          selectedCategory: categoryName(databaseCategoryById.get(item.transaction.id)),
        });
      }
      for (const item of routePlan.aiTransactions) {
        diagnosticSink({
          type: "decision",
          transactionId: item.transaction.id,
          description: item.transaction.description,
          normalizedDescription: item.normalizedDescription,
          kind,
          historicalMatchCount: item.history?.total ?? 0,
          history: toDiagnosticHistory(item.history),
          route: "ai",
          reason: item.decision.reason,
          selectedCategory: null,
        });
      }
    }

    for (let i = 0; i < routePlan.aiTransactions.length; i += batchSize) {
      const batchPlan = routePlan.aiTransactions.slice(i, i + batchSize);
      const batch = batchPlan.map((item) => item.transaction);
      const readyProvider = await getReadyAIProvider();
      if (!readyProvider) break;

      let observedPrompt = { systemPrompt: "", userPrompt: "" };
      try {
        const mappings = await readyProvider.categorize(
          batch.map((txn): TransactionForCategorization => {
            const base = {
              description: txn.description,
              amount: txn.chargedAmount,
              currency: txn.originalCurrency,
              memo: txn.memo,
            };
            // The structured fields a variant may render. Bank details are
            // not stored in the database, so they stay empty here.
            return promptVariant
              ? {
                  ...base,
                  signedAmount: txn.chargedAmount,
                  date: txn.date,
                  source: promptSource(txn.provider),
                  details: null,
                }
              : base;
          }),
          categoryInput,
          {
            pastCorrections,
            matchingHistory: buildBatchMatchingHistory(batchPlan),
            onPrompt(observation) {
              observedPrompt = observation;
            },
            ...(variantOptions ? { variant: variantOptions } : {}),
          }
        );

        let updates: {
          id: number;
          categoryId: number;
          aiConfidence: number | null;
        }[] = [];
        const reviewFlags: { id: number; needsReview: boolean }[] = [];
        const kindFlips: number[] = [];

        for (const mapping of mappings) {
          const category = aiCategories.find(
            (c) => c.name === mapping.categoryName
          );
          const txn = batch[mapping.index];
          if (!category || !txn) continue;
          const confidence = mapping.confidence ?? null;
          updates.push({
            id: txn.id,
            categoryId: category.id,
            aiConfidence: confidence,
          });
          if (category.kind !== kind) kindFlips.push(txn.id);
          // A missing confidence is always reviewed. The policy sees the AI's
          // everyday category, before trip version mapping, because its
          // thresholds are fitted on everyday predictions.
          reviewFlags.push({
            id: txn.id,
            needsReview:
              confidence == null ||
              (reviewPolicy
                ? reviewPolicy(category.name, confidence)
                : confidence <= LOW_CONFIDENCE_MAX),
          });
        }

        updates = mapToTripVersions(workspaceId, updates, tripIndex);
        batchUpdateCategories(workspaceId, updates);
        // Only a cross-kind variant offers signed leaves of the other kind.
        const otherKind = kind === "expense" ? "income" : "expense";
        for (const id of kindFlips) setTransactionKind(workspaceId, id, otherKind);
        batchSetNeedsReview(workspaceId, reviewFlags);
        categorized += updates.length;
        diagnosticSink?.({
          type: "ai-batch",
          kind,
          transactionIds: batch.map((transaction) => transaction.id),
          systemPrompt: observedPrompt.systemPrompt,
          userPrompt: observedPrompt.userPrompt,
          mappings,
          updates: updates.map((update) => ({
            ...update,
            needsReview:
              reviewFlags.find((flag) => flag.id === update.id)?.needsReview ??
              false,
          })),
          error: null,
        });
      } catch (err) {
        console.error(`[sync] AI categorization batch failed (${kind}):`, err);
        if (!aiWarning) {
          aiWarning = friendlyAIError(err, settings);
        }
        diagnosticSink?.({
          type: "ai-batch",
          kind,
          transactionIds: batch.map((transaction) => transaction.id),
          systemPrompt: observedPrompt.systemPrompt,
          userPrompt: observedPrompt.userPrompt,
          mappings: [],
          updates: [],
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  return { categorized, aiWarning };
}
