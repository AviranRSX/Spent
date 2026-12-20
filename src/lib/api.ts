import type {
  SetupStatus,
  AppSettings,
  TransactionWithCategory,
  DashboardSummary,
  Category,
  SyncRun,
  Budget,
  BudgetMode,
  Integration,
  Workspace,
  HomePayload,
  ActivitySnapshot,
  ImportSource,
  ImportSourceKind,
  ImportTemplateType,
  DataSourceMode,
  PhoneSyncStatus,
} from "./types";
import type {
  NeedsTripItem,
  TransactionTripInfo,
  Trip,
  TripDetail,
  TripInput,
  TripPatch,
  TripsOverview,
} from "./trips/types";
import type {
  Property,
  PropertyEntry,
  PropertyEntryInput,
  PropertyInput,
  PropertyPatch,
  RealEstateResponse,
} from "./real-estate/types";
import type { TransactionSourceType } from "./transaction-source-types";
import type {
  CategorizationRule,
  CategorizationRuleView,
} from "./categorization-rules";
import { buildImportCommitFiles } from "./imports/batch-staging";
import type { ImportPreviewFile } from "./imports/import-types";
export type {
  ImportFileIssue,
  ImportPreviewFile,
  ImportPreviewRow,
  ImportPreviewSummary,
  ImportRowIssue,
} from "./imports/import-types";
import { getActiveWorkspaceIdSync } from "./workspace-store";
import { apiFetch } from "./api-transport";

const BASE = "";

function withWorkspaceHeader(init?: RequestInit): RequestInit {
  const wsId = getActiveWorkspaceIdSync();
  const headers = new Headers(init?.headers);
  if (wsId != null && !headers.has("x-workspace-id")) {
    headers.set("x-workspace-id", String(wsId));
  }
  return { ...init, headers };
}

async function fetchJSON<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await apiFetch(`${BASE}${url}`, withWorkspaceHeader(init));
  if (!res.ok) {
    const text = await res.text().catch(() => "Request failed");
    throw new Error(text);
  }
  return res.json() as Promise<T>;
}

export function listWorkspaces() {
  return fetchJSON<Workspace[]>("/api/workspaces");
}

export function createWorkspace(name: string) {
  return fetchJSON<Workspace>("/api/workspaces", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  });
}

export function renameWorkspace(id: number, name: string) {
  return fetchJSON<Workspace>(`/api/workspaces/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  });
}

export function deleteWorkspace(id: number) {
  return fetchJSON<{ success: boolean }>(`/api/workspaces/${id}`, {
    method: "DELETE",
  });
}

export function getSetupStatus() {
  return fetchJSON<SetupStatus>("/api/setup/status");
}

export function saveDataSourceMode(mode: DataSourceMode) {
  return fetchJSON<{ success: boolean; dataSourceMode: DataSourceMode }>(
    "/api/setup/data-source",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode }),
    }
  );
}

export function listImportSources() {
  return fetchJSON<ImportSource[]>("/api/import-sources");
}

export function createImportSource(input: {
  label: string;
  kind: ImportSourceKind;
  templateType: ImportTemplateType;
  accountHint?: string | null;
}) {
  return fetchJSON<{ success: boolean; sourceId: number }>("/api/import-sources", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

export function saveBankCredentials(
  provider: string,
  credentials: Record<string, string>,
  options?: {
    label?: string;
    credentialId?: number;
    requiresManualTwoFactor?: boolean;
  }
) {
  return fetchJSON<{ success: boolean; credentialId: number }>("/api/setup/bank", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      provider,
      credentials,
      ...(options?.label !== undefined ? { label: options.label } : {}),
      ...(options?.credentialId !== undefined
        ? { credentialId: options.credentialId }
        : {}),
      ...(options?.requiresManualTwoFactor !== undefined
        ? { requiresManualTwoFactor: options.requiresManualTwoFactor }
        : {}),
    }),
  });
}

export function updateIntegrationSettings(
  credentialId: number,
  updates: { requiresManualTwoFactor?: boolean; resetTwoFactorToken?: boolean }
) {
  return fetchJSON<{ success: boolean }>(`/api/integrations/${credentialId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(updates),
  });
}

export function submitSyncOtp(syncRunId: number, code: string) {
  return fetchJSON<{ success: boolean }>("/api/sync/otp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ syncRunId, code }),
  });
}

export function testBankConnection(
  provider: string,
  options?: { credentialId?: number; credentials?: Record<string, string> }
) {
  return fetchJSON<{
    success: boolean;
    message: string;
    accountsFound?: number;
  }>("/api/setup/bank/test", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      provider,
      ...(options?.credentialId !== undefined
        ? { credentialId: options.credentialId }
        : {}),
      ...(options?.credentials !== undefined
        ? { credentials: options.credentials }
        : {}),
    }),
  });
}

export function saveAIConfig(config: {
  provider: AppSettings["aiProvider"];
  /** Claude or OpenAI key, depending on `provider`. Omit to keep the stored key. */
  apiKey?: string;
  claudeModel?: string;
  openaiModel?: string;
  ollamaUrl?: string;
  ollamaModel?: string;
}) {
  return fetchJSON<{ success: boolean }>("/api/setup/ai", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(config),
  });
}

export function getSettings() {
  return fetchJSON<AppSettings>("/api/settings");
}

export function updateSettings(settings: Partial<AppSettings>) {
  return fetchJSON<AppSettings>("/api/settings", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(settings),
  });
}

export type TransactionKindFilter = "expense" | "income" | "all";
export type TransactionKind = "expense" | "income" | "transfer";
export type CategoryKindFilter = "expense" | "income";

export interface TransactionsSummary {
  income: {
    total: number;
    count: number;
    largest: TransactionWithCategory | null;
  };
  expense: {
    total: number;
    count: number;
    largest: TransactionWithCategory | null;
  };
  net: number;
  topMerchants: { description: string; total: number; count: number }[];
  pendingReviewCount: number;
}

export function getTransactionsSummary(params: {
  from: string;
  to: string;
  credentialIds?: number[];
  sourceType?: TransactionSourceType;
}) {
  const sp = new URLSearchParams({ from: params.from, to: params.to });
  if (params.sourceType && params.sourceType !== "all") {
    sp.set("sourceType", params.sourceType);
  }
  if (params.credentialIds?.length) {
    for (const id of params.credentialIds) {
      sp.append("credentialIds", String(id));
    }
  }
  return fetchJSON<TransactionsSummary>(`/api/transactions/summary?${sp}`);
}

export function getTransactions(params: {
  from?: string;
  to?: string;
  search?: string;
  category?: number;
  categoryIds?: number[];
  sort?: string;
  order?: "asc" | "desc";
  limit?: number;
  offset?: number;
  kind?: TransactionKindFilter;
  provider?: string;
  sourceType?: TransactionSourceType;
  needsReview?: boolean;
  uncategorized?: boolean;
  lowConfidence?: boolean;
  credentialIds?: number[];
  accountNumbers?: string[];
}) {
  const searchParams = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value === undefined) return;
    if (
      (key === "categoryIds" ||
        key === "credentialIds" ||
        key === "accountNumbers") &&
      Array.isArray(value)
    ) {
      for (const id of value) searchParams.append(key, String(id));
      return;
    }
    searchParams.set(key, String(value));
  });
  return fetchJSON<{ transactions: TransactionWithCategory[]; total: number }>(
    `/api/transactions?${searchParams}`
  );
}

export interface TransactionAccount {
  accountNumber: string;
  provider: string;
  /** Nickname of the linked scraper credential, if any. */
  label: string | null;
}

export function getTransactionAccountNumbers(params: {
  from?: string;
  to?: string;
  sourceType?: TransactionSourceType;
}) {
  const searchParams = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined) searchParams.set(key, String(value));
  });
  return fetchJSON<TransactionAccount[]>(
    `/api/transactions/account-numbers?${searchParams}`
  );
}

export function setTransactionKind(id: number, kind: TransactionKind) {
  return fetchJSON<{ success: boolean }>(`/api/transactions/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ kind }),
  });
}

export function approveTransactionCategory(id: number) {
  return fetchJSON<{ success: boolean }>(`/api/transactions/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ approve: true }),
  });
}

export function getSummary(params: {
  from: string;
  to: string;
  months?: number;
  sourceType?: TransactionSourceType;
}) {
  const searchParams = new URLSearchParams({
    from: params.from,
    to: params.to,
  });
  if (params.months) searchParams.set("months", String(params.months));
  if (params.sourceType && params.sourceType !== "all") {
    searchParams.set("sourceType", params.sourceType);
  }
  return fetchJSON<DashboardSummary>(`/api/summary?${searchParams}`);
}

export function getHome(month?: string) {
  const qs = month ? `?month=${encodeURIComponent(month)}` : "";
  return fetchJSON<HomePayload>(`/api/home${qs}`);
}

export function getActivity() {
  return fetchJSON<ActivitySnapshot>(`/api/activity`);
}

export function getCategories(kind?: CategoryKindFilter) {
  const qs = kind ? `?kind=${kind}` : "";
  return fetchJSON<Category[]>(`/api/categories${qs}`);
}

export function updateTransactionCategory(id: number, categoryId: number) {
  return fetchJSON<{ success: boolean }>(`/api/transactions/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ categoryId }),
  });
}

export interface CategoryChildBreakdown {
  id: number;
  name: string;
  color: string;
  icon: string | null;
  spent: number;
  budget: number;
  budgetMode: BudgetMode;
  isAutoBudget: boolean;
  percentSpent: number;
}

export interface CategoryDetail {
  category: {
    id: number;
    parentId: number | null;
    name: string;
    color: string;
    icon: string | null;
    kind: "expense" | "income";
    budgetMode: BudgetMode;
    isParent: boolean;
  };
  spent: number;
  budget: number;
  isAutoBudget: boolean;
  budgetSource: "own" | "rollup" | "leaf";
  vsTypical: { typical: number; percentDiff: number } | null;
  remaining: number;
  percentSpent: number;
  transactionCount: number;
  avgPerTransaction: number;
  vsLastMonth: number | null;
  prevSpent: number;
  prevPeriodLabel: string;
  dailySpend: Array<{ date: string; amount: number }>;
  topMerchants: Array<{ merchant: string; amount: number; count: number }>;
  transactions: TransactionWithCategory[];
  needsReviewTransactions: TransactionWithCategory[];
  needsReviewCount: number;
  period: { from: string; to: string };
  children: CategoryChildBreakdown[] | null;
}

export function getCategoryDetail(
  id: number,
  params: { from: string; to: string }
) {
  const sp = new URLSearchParams({ from: params.from, to: params.to });
  return fetchJSON<CategoryDetail>(`/api/categories/${id}/detail?${sp}`);
}

export function getBudgets() {
  return fetchJSON<Budget[]>("/api/budgets");
}

export function updateBudget(categoryId: number, amount: number | null) {
  return fetchJSON<{ success: boolean }>("/api/budgets", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ categoryId, amount }),
  });
}

export function updateCategoryBudgetMode(
  categoryId: number,
  mode: BudgetMode
) {
  return fetchJSON<{ success: boolean }>(`/api/categories/${categoryId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ budgetMode: mode }),
  });
}

export function updateCategorySigned(categoryId: number, signed: boolean) {
  return fetchJSON<{ success: boolean }>(`/api/categories/${categoryId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ signed }),
  });
}

export function updateCategoryDescription(
  categoryId: number,
  description: string | null
) {
  return fetchJSON<{ success: boolean }>(`/api/categories/${categoryId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ description }),
  });
}

export function setCategoryParent(
  categoryId: number,
  parentId: number | null
) {
  return fetchJSON<{ success: boolean }>(`/api/categories/${categoryId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ parentId }),
  });
}

/** Links a trip-only category to its everyday category, or unlinks it with null. */
export function setCategoryTripVersionOf(
  categoryId: number,
  tripVersionOf: number | null
) {
  return fetchJSON<{ success: boolean }>(`/api/categories/${categoryId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tripVersionOf }),
  });
}

export function createCategory(input: {
  name: string;
  kind: CategoryKindFilter;
  isParent?: boolean;
  icon?: string;
  description?: string | null;
}) {
  return fetchJSON<Category>("/api/categories", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

export function setBudgetModesBulk(budgetedIds: number[]) {
  return fetchJSON<{ success: boolean }>("/api/categories/budget-modes", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ budgetedIds }),
  });
}

export function listIntegrations() {
  return fetchJSON<Integration[]>("/api/integrations");
}

export interface DeleteTransactionsResult {
  success: boolean;
  deleted: { txCount: number; syncCount: number; memoryCount: number };
}

export function deleteAllTransactions() {
  return fetchJSON<DeleteTransactionsResult>("/api/data/transactions", {
    method: "DELETE",
  });
}

export function deleteIntegration(credentialId: number) {
  return fetchJSON<{ success: boolean }>(`/api/integrations/${credentialId}`, {
    method: "DELETE",
  });
}

export function getIntegrationCredentials(credentialId: number) {
  return fetchJSON<{
    credentials: Record<string, string> | null;
    label: string | null;
    provider: string | null;
    requiresManualTwoFactor: boolean;
    hasTwoFactorToken: boolean;
  }>(`/api/integrations/${credentialId}`);
}

export function deleteCategory(categoryId: number) {
  return fetchJSON<{
    success: boolean;
    deletedCategoryId: number;
    unassignedTransactionCount: number;
  }>(`/api/categories/${categoryId}`, {
    method: "DELETE",
  });
}

export interface CategorizeAssignment {
  transactionId: number;
  description: string;
  categoryName: string;
  isNew: boolean;
  kind: CategoryKindFilter;
  aiConfidence: number | null;
}

export interface CategorizeProposal {
  name: string;
  kind: CategoryKindFilter;
  transactionIds: number[];
  samples: string[];
}

export interface CategorizePreview {
  uncategorizedCount: number;
  assignments: CategorizeAssignment[];
  proposedCategories: CategorizeProposal[];
  existingCategoryUsage: Record<string, number>;
  errors?: string[];
}

export function previewCategorize() {
  return fetchJSON<CategorizePreview>("/api/categorize/preview", {
    method: "POST",
  });
}

export interface CategorizePreviewProgress {
  processed: number;
  total: number;
  currentStart?: number;
  currentEnd?: number;
}

export async function previewCategorizeStream(
  onProgress: (progress: CategorizePreviewProgress) => void
) {
  const res = await apiFetch(
    "/api/categorize/preview/stream",
    withWorkspaceHeader({ method: "POST" })
  );
  if (!res.ok) {
    const text = await res.text().catch(() => "AI category preview failed");
    throw new Error(text);
  }

  const reader = res.body?.getReader();
  if (!reader) {
    throw new Error("AI category preview stream is unavailable");
  }

  const decoder = new TextDecoder();
  let buffer = "";
  let currentEvent = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";

    for (const line of lines) {
      if (line.startsWith("event: ")) {
        currentEvent = line.slice(7).trim();
        continue;
      }

      if (!line.startsWith("data: ") || !currentEvent) continue;

      const data = JSON.parse(line.slice(6)) as unknown;
      if (currentEvent === "progress") {
        onProgress(data as CategorizePreviewProgress);
      } else if (currentEvent === "complete") {
        return data as CategorizePreview;
      } else if (currentEvent === "error") {
        const error = data as { message?: string };
        throw new Error(error.message ?? "AI category preview failed");
      }
      currentEvent = "";
    }
  }

  throw new Error("AI category preview ended before completion");
}

export function applyCategorize(payload: {
  assignments: Array<{
    transactionId: number;
    categoryName: string;
    isNew: boolean;
    kind?: CategoryKindFilter;
    aiConfidence?: number | null;
  }>;
  approvedNewCategoryNames: string[];
  rejectionFallbacks?: Record<string, string>;
}) {
  return fetchJSON<{
    appliedCount: number;
    createdCategoriesCount: number;
    skippedCount: number;
  }>("/api/categorize/apply", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export type SyncEventType =
  | "plan"
  | "provider-start"
  | "provider-done"
  | "provider-2fa-needed"
  | "provider-2fa-submitted"
  | "provider-2fa-manual"
  | "stage"
  | "complete"
  | "error";

export interface SyncProgressEvent {
  type: SyncEventType;
  data: Record<string, unknown>;
}

export function startSync(
  credentialId: number | undefined,
  onEvent: (event: SyncProgressEvent) => void
): { cancel: () => void } {
  const controller = new AbortController();

  (async () => {
    try {
      const res = await apiFetch(
        "/api/sync",
        withWorkspaceHeader({
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(
            credentialId != null ? { credentialId } : {}
          ),
          signal: controller.signal,
        })
      );

      const reader = res.body?.getReader();
      if (!reader) return;

      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        let currentEvent = "";
        for (const line of lines) {
          if (line.startsWith("event: ")) {
            currentEvent = line.slice(7).trim();
          } else if (line.startsWith("data: ") && currentEvent) {
            try {
              const data = JSON.parse(line.slice(6));
              onEvent({ type: currentEvent as SyncProgressEvent["type"], data });
            } catch {
              // skip malformed JSON
            }
            currentEvent = "";
          }
        }
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      onEvent({
        type: "error",
        data: { message: "Connection to sync service lost" },
      });
    }
  })();

  return { cancel: () => controller.abort() };
}

export function previewImportFiles(files: Array<{ file: File }>) {
  const form = new FormData();
  for (const item of files) form.append("files", item.file);
  return fetchJSON<{ success: boolean; files: ImportPreviewFile[] }>(
    "/api/imports/preview",
    { method: "POST", body: form }
  );
}

export function commitImportPreview(
  files: ImportPreviewFile[],
  options: { categorize?: boolean } = {}
) {
  return fetchJSON<{
    success: boolean;
    added: number;
    updated: number;
    categorized: number;
    aiWarning: string | null;
  }>("/api/imports/commit", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      files: buildImportCommitFiles(files),
      categorize: options.categorize,
    }),
  });
}

export interface BudgetSuggestion {
  categoryId: number;
  categoryName: string;
  mean: number;
  median: number;
  suggestedBudget: number;
}

export interface TotalBudgetSuggestion {
  mean: number;
  median: number;
  suggestedBudget: number;
}

export interface BudgetSuggestionsResponse {
  hasEnoughHistory: boolean;
  message: string | null;
  months: string[];
  selectedMonthCount: number;
  minMonthCount: number;
  maxMonthCount: number;
  categorySuggestions: BudgetSuggestion[];
  totalBudgetSuggestion: TotalBudgetSuggestion | null;
}

export interface ApplyBudgetSuggestionsResponse {
  success: boolean;
  appliedCategoryCount: number;
  monthlyTarget: number | null;
}

export function getBudgetSuggestions(months?: number) {
  const qs = months == null ? "" : `?months=${months}`;
  return fetchJSON<BudgetSuggestionsResponse>(`/api/budget-suggestions${qs}`);
}

export function applyBudgetSuggestions(input: {
  categoryBudgets: Array<{ categoryId: number; amount: number }>;
  monthlyTarget?: number | null;
}) {
  return fetchJSON<ApplyBudgetSuggestionsResponse>(
    "/api/budget-suggestions",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    }
  );
}

// Placeholder for last sync info
export function getLastSync() {
  return fetchJSON<SyncRun | null>("/api/sync/last").catch(() => null);
}

export interface PullProgress {
  status: string;
  digest?: string;
  total?: number;
  completed?: number;
  speed?: number;
  etaSeconds?: number | null;
}

export interface PullEvent {
  type: "progress" | "complete" | "error";
  data: PullProgress & { message?: string };
}

export function listOllamaModels(url?: string) {
  const qs = url ? `?url=${encodeURIComponent(url)}` : "";
  return fetchJSON<{ models: string[]; error?: string }>(
    `/api/ai/ollama/models${qs}`
  );
}

export function pullOllamaModel(
  model: string,
  url: string | undefined,
  onEvent: (event: PullEvent) => void
): { cancel: () => void } {
  const controller = new AbortController();

  (async () => {
    try {
      const res = await apiFetch(
        "/api/ai/ollama/pull",
        withWorkspaceHeader({
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model, url }),
          signal: controller.signal,
        })
      );

      const reader = res.body?.getReader();
      if (!reader) return;

      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        let currentEvent = "";
        for (const line of lines) {
          if (line.startsWith("event: ")) {
            currentEvent = line.slice(7).trim();
          } else if (line.startsWith("data: ") && currentEvent) {
            try {
              const data = JSON.parse(line.slice(6));
              onEvent({ type: currentEvent as PullEvent["type"], data });
            } catch {
              // skip
            }
            currentEvent = "";
          }
        }
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      onEvent({
        type: "error",
        data: { status: "error", message: "Connection to pull endpoint lost" },
      });
    }
  })();

  return { cancel: () => controller.abort() };
}

export function getTrips() {
  return fetchJSON<TripsOverview>("/api/trips");
}

export function createTrip(input: TripInput) {
  return fetchJSON<Trip>("/api/trips", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

export function updateTrip(id: number, patch: TripPatch) {
  return fetchJSON<Trip>(`/api/trips/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
}

export function deleteTrip(id: number) {
  return fetchJSON<{ success: boolean }>(`/api/trips/${id}`, {
    method: "DELETE",
  });
}

export function getTripDetail(id: number) {
  return fetchJSON<TripDetail>(`/api/trips/${id}`);
}

export function detectTrips() {
  return fetchJSON<{ created: number }>("/api/trips/detect", { method: "POST" });
}

export function getNeedsTrip() {
  return fetchJSON<{ items: NeedsTripItem[] }>("/api/trips/needs-trip");
}

export function assignTransactionsToTrip(
  transactionIds: number[],
  tripId: number | null
) {
  return fetchJSON<{ success: boolean; count: number }>(
    "/api/trips/assignments",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ transactionIds, tripId }),
    }
  );
}

export function revertTripAssignments(transactionIds: number[]) {
  return fetchJSON<{ success: boolean; count: number }>(
    "/api/trips/assignments",
    {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ transactionIds }),
    }
  );
}

export function getTripMemberships(transactionIds: number[]) {
  const sp = new URLSearchParams();
  for (const id of transactionIds) sp.append("ids", String(id));
  return fetchJSON<Record<number, TransactionTripInfo>>(
    `/api/trips/memberships?${sp}`
  );
}

export function previewTripTravelRecategorize(tripId: number) {
  return fetchJSON<CategorizePreview>(`/api/trips/${tripId}/recategorize`, {
    method: "POST",
  });
}

export function getRealEstate() {
  return fetchJSON<RealEstateResponse>("/api/real-estate");
}

export function createProperty(input: PropertyInput) {
  return fetchJSON<Property>("/api/real-estate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

export function updateProperty(patch: PropertyPatch) {
  return fetchJSON<Property>("/api/real-estate", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
}

export function addPropertyEntry(input: PropertyEntryInput) {
  return fetchJSON<PropertyEntry>("/api/real-estate/entries", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

export function updatePropertyEntry(id: number, input: PropertyEntryInput) {
  return fetchJSON<PropertyEntry>(`/api/real-estate/entries/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

export function deletePropertyEntry(id: number) {
  return fetchJSON<{ success: boolean }>(`/api/real-estate/entries/${id}`, {
    method: "DELETE",
  });
}

export function getPhoneSyncStatus() {
  return fetchJSON<PhoneSyncStatus>("/api/phone-sync");
}

export function runPhoneSyncNow() {
  return fetchJSON<PhoneSyncStatus>("/api/phone-sync/run", { method: "POST" });
}

export function updatePhoneSyncSettings(input: {
  enabled?: boolean;
  folder?: string;
  passphrase?: string;
}) {
  return fetchJSON<PhoneSyncStatus>("/api/phone-sync/settings", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

export function checkPhoneSyncFolder(folder: string) {
  return fetchJSON<
    { ok: true } | { ok: false; reason: "folder_unavailable" | "not_writable" }
  >("/api/phone-sync/check-folder", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ folder }),
  });
}

export function getRules() {
  return fetchJSON<CategorizationRuleView[]>("/api/rules");
}

export function createRule(input: {
  transactionId: number;
  categoryId: number;
  validFrom: string | null;
  validUntil: string | null;
  applyToPast: boolean;
}) {
  return fetchJSON<{ rule: CategorizationRule; applied: number }>("/api/rules", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

export function previewRule(params: {
  transactionId: number;
  validFrom: string | null;
  validUntil: string | null;
}) {
  const sp = new URLSearchParams({ transactionId: String(params.transactionId) });
  if (params.validFrom) sp.set("validFrom", params.validFrom);
  if (params.validUntil) sp.set("validUntil", params.validUntil);
  return fetchJSON<{ matchCount: number }>(`/api/rules/preview?${sp}`);
}

export function extendRule(id: number, validUntil: string) {
  return fetchJSON<{ success: boolean }>(`/api/rules/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ validUntil }),
  });
}

export function dismissRuleEnd(id: number) {
  return fetchJSON<{ success: boolean }>(`/api/rules/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ endDismissed: true }),
  });
}

export function deleteRule(id: number) {
  return fetchJSON<{ success: boolean }>(`/api/rules/${id}`, {
    method: "DELETE",
  });
}
