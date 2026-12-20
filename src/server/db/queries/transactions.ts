import "server-only";

import { getDb } from "../index";
import { LOW_CONFIDENCE_MAX } from "@/lib/transaction-review-filter";
import { computeDedupHash } from "../../lib/dedup";
import {
  applyLegacyRefundRepairs,
  planLegacyRefundRepairs,
} from "../../lib/legacy-card-refunds";
import {
  applyIdentifierUpgrades,
  planPartialIdentifierMatches,
} from "../../lib/partial-identifiers";
import { combineTransactionPageSummaryTotals } from "../../lib/transaction-summary";
import { detectKind } from "../../lib/transfers";
import { normalizeMerchant } from "../../lib/merchant-normalization";
import { amountKey } from "@/lib/categorization-rules";
import {
  queryCategorizedDescriptionCounts,
  type CategorizedDescriptionCountRow,
} from "../../sync/description-history";
import type {
  TransactionWithCategory,
  MonthlySummary,
  MerchantSummary,
  CategoryBreakdown,
} from "@/lib/types";
import {
  isTransactionSortField,
  TRANSACTION_SORT_SQL,
} from "@/lib/transaction-sort";
import {
  BANK_TRANSACTION_PROVIDERS,
  CARD_TRANSACTION_PROVIDERS,
  type TransactionSourceType,
} from "@/lib/transaction-source-types";
export type TransactionKindFilter = "expense" | "income" | "all";

interface RawTransaction {
  accountNumber: string;
  date: string;
  processedDate: string;
  originalAmount: number;
  originalCurrency: string;
  chargedAmount: number;
  chargedCurrency?: string;
  description: string;
  memo?: string;
  type: "normal" | "installments";
  status: "completed" | "pending";
  identifier?: string | number;
  installmentNumber?: number;
  installmentTotal?: number;
}

interface InsertResult {
  added: number;
  updated: number;
}

export function insertTransactions(
  workspaceId: number,
  transactions: RawTransaction[],
  provider: string,
  credentialId: number | null,
  syncRunId: number,
  options: { importSourceId?: number | null } = {}
): InsertResult {
  const db = getDb();
  let added = 0;
  let updated = 0;

  const hashCounts = new Map<string, number>();

  const existingCountStmt = db.prepare(
    "SELECT COUNT(*) as count FROM transactions WHERE workspace_id = ? AND dedup_hash = ?"
  );

  const insertStmt = db.prepare(`
    INSERT INTO transactions (
      workspace_id, account_number, date, processed_date, original_amount, original_currency,
      charged_amount, charged_currency, description, memo, type, status,
      identifier, installment_number, installment_total, provider, credential_id,
      sync_run_id, import_source_id, dedup_hash, dedup_sequence, kind
    ) VALUES (
      @workspaceId, @accountNumber, @date, @processedDate, @originalAmount, @originalCurrency,
      @chargedAmount, @chargedCurrency, @description, @memo, @type, @status,
      @identifier, @installmentNumber, @installmentTotal, @provider, @credentialId,
      @syncRunId, @importSourceId, @dedupHash, @dedupSequence, @kind
    )
    ON CONFLICT(workspace_id, dedup_hash, dedup_sequence) DO UPDATE SET
      status = CASE WHEN transactions.status = 'pending' THEN excluded.status ELSE transactions.status END,
      charged_amount = CASE WHEN transactions.status = 'pending' THEN excluded.charged_amount ELSE transactions.charged_amount END,
      processed_date = CASE WHEN transactions.status = 'pending' THEN excluded.processed_date ELSE transactions.processed_date END,
      kind = transactions.kind,
      memo = COALESCE(NULLIF(transactions.memo, ''), excluded.memo),
      updated_at = CASE WHEN transactions.status = 'pending' THEN datetime('now') ELSE transactions.updated_at END
  `);

  const batchInsert = db.transaction(() => {
    const repairs = planLegacyRefundRepairs(provider, transactions, (hash) => {
      const row = existingCountStmt.get(workspaceId, hash) as { count: number };
      return row.count;
    });
    updated += applyLegacyRefundRepairs(db, workspaceId, repairs);

    const storedCount = (hash: string) =>
      (existingCountStmt.get(workspaceId, hash) as { count: number }).count;
    const partial = planPartialIdentifierMatches(
      db,
      workspaceId,
      provider,
      transactions,
      storedCount
    );
    updated += applyIdentifierUpgrades(db, workspaceId, partial.upgrades, storedCount);

    for (const txn of partial.transactions) {
      const hash = computeDedupHash({
        accountNumber: txn.accountNumber,
        date: txn.date,
        originalAmount: txn.originalAmount,
        originalCurrency: txn.originalCurrency,
        description: txn.description,
        identifier: txn.identifier,
        installmentNumber: txn.installmentNumber,
        installmentTotal: txn.installmentTotal,
      });

      const batchCount = (hashCounts.get(hash) ?? 0) + 1;
      hashCounts.set(hash, batchCount);

      const { count: existingCount } = existingCountStmt.get(workspaceId, hash) as {
        count: number;
      };

      const sequence = batchCount - 1;
      const kind = detectKind(txn.description, provider, txn.chargedAmount);

      const params = {
        workspaceId,
        accountNumber: txn.accountNumber,
        date: txn.date,
        processedDate: txn.processedDate,
        originalAmount: txn.originalAmount,
        originalCurrency: txn.originalCurrency,
        chargedAmount: txn.chargedAmount,
        chargedCurrency: txn.chargedCurrency ?? null,
        description: txn.description,
        memo: txn.memo ?? null,
        type: txn.type,
        status: txn.status,
        identifier: txn.identifier != null ? String(txn.identifier) : null,
        installmentNumber: txn.installmentNumber ?? null,
        installmentTotal: txn.installmentTotal ?? null,
        provider,
        credentialId,
        syncRunId: syncRunId,
        importSourceId: options.importSourceId ?? null,
        dedupHash: hash,
        dedupSequence: sequence,
        kind,
      };

      if (batchCount > existingCount) {
        insertStmt.run(params);
        added++;
      } else {
        const result = insertStmt.run(params);
        if (result.changes > 0) {
          updated++;
        }
      }
    }
  });

  batchInsert();
  return { added, updated };
}

interface QueryParams {
  from?: string;
  to?: string;
  search?: string;
  category?: number;
  /**
   * Multi-id filter for parent-category aggregation. Takes precedence over
   * `category` when present and non-empty. Use it to fetch transactions
   * across all children of a parent category.
   */
  categoryIds?: number[];
  sort?: string;
  order?: "asc" | "desc";
  limit?: number;
  offset?: number;
  kind?: TransactionKindFilter;
  provider?: string;
  sourceType?: TransactionSourceType;
  needsReview?: boolean;
  /** Rows with no category yet. */
  uncategorized?: boolean;
  /** AI-categorized rows at or below LOW_CONFIDENCE_MAX that still need review. */
  lowConfidence?: boolean;
  accountNumbers?: string[];
  /** @deprecated Use credentialIds */
  credentialId?: number;
  credentialIds?: number[];
}

function appendCredentialIdsFilter(
  conditions: string[],
  values: (string | number)[],
  credentialIds: number[] | undefined,
  columnPrefix = ""
): void {
  if (!credentialIds || credentialIds.length === 0) return;
  const col = `${columnPrefix}credential_id`;
  const placeholders = credentialIds.map(() => "?").join(",");
  conditions.push(`${col} IN (${placeholders})`);
  for (const id of credentialIds) values.push(id);
}

function appendProviderListFilter(
  conditions: string[],
  values: (string | number)[],
  providers: readonly string[],
  columnPrefix = ""
): void {
  if (providers.length === 0) return;
  const col = `${columnPrefix}provider`;
  const placeholders = providers.map(() => "?").join(",");
  conditions.push(`${col} IN (${placeholders})`);
  for (const provider of providers) values.push(provider);
}

function appendTransferCategoryExclusion(
  conditions: string[],
  columnPrefix = ""
): void {
  conditions.push(`NOT EXISTS (
    SELECT 1 FROM categories transfer_category
    WHERE transfer_category.id = ${columnPrefix}category_id
      AND transfer_category.workspace_id = ${columnPrefix}workspace_id
      AND transfer_category.name = 'Transfers'
  )`);
}

function appendAccountNumbersFilter(
  conditions: string[],
  values: (string | number)[],
  accountNumbers: string[] | undefined,
  columnPrefix = ""
): void {
  const cleanAccountNumbers = [
    ...new Set(
      (accountNumbers ?? [])
        .map((accountNumber) => accountNumber.trim())
        .filter((accountNumber) => accountNumber.length > 0)
    ),
  ];
  if (cleanAccountNumbers.length === 0) return;
  const col = `TRIM(${columnPrefix}account_number)`;
  const placeholders = cleanAccountNumbers.map(() => "?").join(",");
  conditions.push(`${col} IN (${placeholders})`);
  for (const accountNumber of cleanAccountNumbers) values.push(accountNumber);
}

function providersForSourceType(
  sourceType: TransactionSourceType | undefined
): readonly string[] | null {
  if (sourceType === "bank") return BANK_TRANSACTION_PROVIDERS;
  if (sourceType === "card") return CARD_TRANSACTION_PROVIDERS;
  return null;
}

interface SpendingMetricParams {
  sourceType?: TransactionSourceType;
  excludeTransfers?: boolean;
}

function resolveSortSql(sort: string | undefined): string {
  if (isTransactionSortField(sort)) {
    return TRANSACTION_SORT_SQL[sort];
  }
  return TRANSACTION_SORT_SQL.date;
}

const TRANSACTION_LIST_FROM = `
  FROM transactions t
  LEFT JOIN categories c ON t.category_id = c.id
  LEFT JOIN bank_credentials bc ON t.credential_id = bc.id`;

const TRANSACTION_LIST_SELECT = `
  SELECT t.*, c.name AS category_name, c.color AS category_color,
         bc.label AS account_label
  ${TRANSACTION_LIST_FROM}`;

export function queryTransactions(
  workspaceId: number,
  params: QueryParams
): { transactions: TransactionWithCategory[]; total: number } {
  const db = getDb();
  const conditions: string[] = ["t.workspace_id = ?"];
  const values: (string | number)[] = [workspaceId];

  if (params.from) {
    conditions.push("t.date >= ?");
    values.push(params.from);
  }
  if (params.to) {
    conditions.push("t.date <= ?");
    values.push(params.to);
  }
  if (params.search) {
    conditions.push("(t.description LIKE ? OR t.memo LIKE ?)");
    const term = `%${params.search}%`;
    values.push(term, term);
  }
  if (params.categoryIds && params.categoryIds.length > 0) {
    const placeholders = params.categoryIds.map(() => "?").join(",");
    conditions.push(`t.category_id IN (${placeholders})`);
    for (const cid of params.categoryIds) values.push(cid);
  } else if (params.category !== undefined) {
    conditions.push("t.category_id = ?");
    values.push(params.category);
  }
  const kind: TransactionKindFilter = params.kind ?? "all";
  if (kind === "income") {
    conditions.push("t.kind = 'income'");
  } else if (kind === "expense") {
    conditions.push("t.kind = 'expense'");
  }
  if (params.provider) {
    conditions.push("t.provider = ?");
    values.push(params.provider);
  } else {
    const providers = providersForSourceType(params.sourceType);
    if (providers) appendProviderListFilter(conditions, values, providers, "t.");
  }
  if (params.needsReview) {
    conditions.push("t.needs_review = 1");
  }
  if (params.uncategorized) {
    conditions.push("t.category_id IS NULL");
  }
  if (params.lowConfidence) {
    conditions.push(
      "t.category_source = 'ai' AND t.ai_confidence IS NOT NULL AND t.ai_confidence <= ? AND t.needs_review = 1"
    );
    values.push(LOW_CONFIDENCE_MAX);
  }
  const credentialIds =
    params.credentialIds && params.credentialIds.length > 0
      ? params.credentialIds
      : params.credentialId != null
        ? [params.credentialId]
        : undefined;
  appendCredentialIdsFilter(conditions, values, credentialIds, "t.");
  appendAccountNumbersFilter(conditions, values, params.accountNumbers, "t.");

  const where = `WHERE ${conditions.join(" AND ")}`;

  const sortSql = resolveSortSql(params.sort);
  const sortOrder = params.order === "asc" ? "ASC" : "DESC";
  const limit = Math.min(params.limit ?? 50, 200);
  const offset = params.offset ?? 0;

  const countRow = db
    .prepare(`SELECT COUNT(*) as total FROM transactions t ${where}`)
    .get(...values) as { total: number };

  const rows = db
    .prepare(
      `${TRANSACTION_LIST_SELECT}
       ${where}
       ORDER BY ${sortSql} ${sortOrder}, t.id DESC
       LIMIT ? OFFSET ?`
    )
    .all(...values, limit, offset);

  return {
    transactions: rows.map(mapTransactionRow),
    total: countRow.total,
  };
}

export interface TransactionAccount {
  accountNumber: string;
  provider: string;
  /** Nickname of the linked scraper credential, if any. */
  label: string | null;
}

/** Distinct (account number, provider) pairs, for the account and card filters. */
export function listTransactionAccountNumbers(
  workspaceId: number,
  params: {
    from?: string;
    to?: string;
    sourceType?: TransactionSourceType;
  } = {}
): TransactionAccount[] {
  const conditions = [
    "t.workspace_id = ?",
    "t.account_number IS NOT NULL",
    "TRIM(t.account_number) != ''",
  ];
  const values: (string | number)[] = [workspaceId];

  if (params.from) {
    conditions.push("t.date >= ?");
    values.push(params.from);
  }
  if (params.to) {
    conditions.push("t.date <= ?");
    values.push(params.to);
  }

  const providers = providersForSourceType(params.sourceType);
  if (providers) appendProviderListFilter(conditions, values, providers, "t.");

  return getDb()
    .prepare(
      `SELECT TRIM(t.account_number) AS accountNumber, t.provider AS provider,
              MAX(NULLIF(TRIM(bc.label), '')) AS label
       FROM transactions t
       LEFT JOIN bank_credentials bc
         ON bc.id = t.credential_id AND bc.workspace_id = t.workspace_id
       WHERE ${conditions.join(" AND ")}
       GROUP BY TRIM(t.account_number), t.provider
       ORDER BY t.provider ASC, TRIM(t.account_number) COLLATE NOCASE ASC`
    )
    .all(...values) as TransactionAccount[];
}

export function getUncategorizedTransactionIds(workspaceId: number): number[] {
  const rows = getDb()
    .prepare(
      "SELECT id FROM transactions WHERE workspace_id = ? AND category_id IS NULL AND kind != 'transfer' ORDER BY date DESC"
    )
    .all(workspaceId) as { id: number }[];
  return rows.map((r) => r.id);
}

export function getUncategorizedIdsByKind(
  workspaceId: number,
  kind: "expense" | "income"
): number[] {
  const rows = getDb()
    .prepare(
      "SELECT id FROM transactions WHERE workspace_id = ? AND category_id IS NULL AND kind = ? ORDER BY date DESC"
    )
    .all(workspaceId, kind) as { id: number }[];
  return rows.map((r) => r.id);
}

export interface CategorizationTransaction {
  id: number;
  description: string;
  chargedAmount: number;
  originalCurrency: string;
  memo: string | null;
  date: string;
  provider: string;
}

export function getTransactionsForCategorization(
  workspaceId: number,
  ids: number[]
): CategorizationTransaction[] {
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => "?").join(",");
  return getDb()
    .prepare(
      `SELECT id, description, charged_amount as chargedAmount,
              original_currency as originalCurrency, memo, date, provider
       FROM transactions WHERE workspace_id = ? AND id IN (${placeholders})`
    )
    .all(workspaceId, ...ids) as CategorizationTransaction[];
}

export function getCategorizedDescriptionCounts(
  workspaceId: number,
  kind: "expense" | "income"
): CategorizedDescriptionCountRow[] {
  const db = getDb();
  const counts = queryCategorizedDescriptionCounts(db, workspaceId, kind);
  const ruleKeys = new Set(
    (
      db
        .prepare(
          "SELECT merchant_key AS merchantKey, amount FROM categorization_rules WHERE workspace_id = ?"
        )
        .all(workspaceId) as { merchantKey: string; amount: number }[]
    ).map((rule) => `${rule.merchantKey}\u0000${amountKey(rule.amount)}`)
  );
  if (ruleKeys.size === 0) return counts;

  // Rows a rule covers (any rule, whatever its dates) must not teach the
  // generic description a category through the history vote.
  const covered = db
    .prepare(
      `SELECT t.description, c.id AS categoryId, t.charged_amount AS amount
       FROM transactions t
       JOIN categories c
         ON c.id = t.category_id
        AND c.workspace_id = t.workspace_id
        AND c.kind = t.kind
       WHERE t.workspace_id = ?
         AND t.kind = ?
         AND t.category_id IS NOT NULL
         AND EXISTS (
           SELECT 1 FROM categorization_rules r
           WHERE r.workspace_id = t.workspace_id
             AND ABS(r.amount - t.charged_amount) < 0.006
         )`
    )
    .all(workspaceId, kind) as { description: string; categoryId: number; amount: number }[];
  const subtract = new Map<string, number>();
  for (const row of covered) {
    if (!ruleKeys.has(`${normalizeMerchant(row.description)}\u0000${amountKey(row.amount)}`)) {
      continue;
    }
    const key = `${row.description}\u0000${row.categoryId}`;
    subtract.set(key, (subtract.get(key) ?? 0) + 1);
  }
  if (subtract.size === 0) return counts;
  return counts
    .map((row) => ({
      ...row,
      count: row.count - (subtract.get(`${row.description}\u0000${row.categoryId}`) ?? 0),
    }))
    .filter((row) => row.count > 0);
}

export function updateTransactionCategory(
  workspaceId: number,
  id: number,
  categoryId: number,
  source: "ai" | "user"
): void {
  getDb()
    .prepare(
      `UPDATE transactions
       SET category_id = ?, category_source = ?, updated_at = datetime('now')
       WHERE workspace_id = ? AND id = ?`
    )
    .run(categoryId, source, workspaceId, id);
}

export function batchUpdateCategories(
  workspaceId: number,
  updates: { id: number; categoryId: number; aiConfidence?: number | null }[]
): void {
  const db = getDb();
  const stmt = db.prepare(
    `UPDATE transactions
     SET category_id = ?, category_source = 'ai', ai_confidence = ?, updated_at = datetime('now')
     WHERE workspace_id = ? AND id = ? AND category_source IS NOT 'user'`
  );

  db.transaction(() => {
    for (const { id, categoryId, aiConfidence } of updates) {
      stmt.run(categoryId, aiConfidence ?? null, workspaceId, id);
    }
  })();
}

/**
 * Rule hits: the user decided this category ahead of time, so the row is
 * filed as a user decision with no review flag, and its kind follows the
 * category (a signed category of the other kind flips it).
 */
export function batchUpdateCategoriesWithKind(
  workspaceId: number,
  updates: { id: number; categoryId: number; kind: "expense" | "income" | "transfer" }[]
): void {
  if (updates.length === 0) return;
  const db = getDb();
  const stmt = db.prepare(
    `UPDATE transactions
     SET category_id = ?, kind = ?, category_source = 'user', ai_confidence = NULL,
         needs_review = 0, updated_at = datetime('now')
     WHERE workspace_id = ? AND id = ? AND category_source IS NOT 'user'`
  );
  db.transaction(() => {
    for (const { id, categoryId, kind } of updates) {
      stmt.run(categoryId, kind, workspaceId, id);
    }
  })();
}


export function getMonthlySummary(
  workspaceId: number,
  months: number,
  params: SpendingMetricParams = {}
): MonthlySummary[] {
  const conditions = [
    "workspace_id = ?",
    "date >= date('now', '-' || ? || ' months')",
    "status = 'completed'",
    "kind = 'expense'",
  ];
  const values: (string | number)[] = [workspaceId, months];
  const providers = providersForSourceType(params.sourceType);
  if (providers) appendProviderListFilter(conditions, values, providers);
  if (params.excludeTransfers) appendTransferCategoryExclusion(conditions);
  return getDb()
    .prepare(
      `SELECT strftime('%Y-%m', date) as month,
              SUM(-charged_amount) as amount
       FROM transactions
       WHERE ${conditions.join(" AND ")}
       GROUP BY month
       ORDER BY month ASC`
    )
    .all(...values) as MonthlySummary[];
}

export function getTopMerchants(
  workspaceId: number,
  from: string,
  to: string,
  limit = 10,
  params: SpendingMetricParams = {}
): MerchantSummary[] {
  const conditions = [
    "workspace_id = ?",
    "date >= ?",
    "date <= ?",
    "status = 'completed'",
    "kind = 'expense'",
  ];
  const values: (string | number)[] = [workspaceId, from, to];
  const providers = providersForSourceType(params.sourceType);
  if (providers) appendProviderListFilter(conditions, values, providers);
  if (params.excludeTransfers) appendTransferCategoryExclusion(conditions);
  return getDb()
    .prepare(
      `SELECT description as name,
              SUM(-charged_amount) as amount,
              COUNT(*) as count
       FROM transactions
       WHERE ${conditions.join(" AND ")}
       GROUP BY description
       ORDER BY amount DESC
       LIMIT ?`
    )
    .all(...values, limit) as MerchantSummary[];
}

export function getCategoryBreakdown(
  workspaceId: number,
  from: string,
  to: string,
  params: SpendingMetricParams = {}
): CategoryBreakdown[] {
  const conditions = [
    "t.workspace_id = ?",
    "t.date >= ?",
    "t.date <= ?",
    "t.status = 'completed'",
    "t.kind = 'expense'",
  ];
  const values: (string | number)[] = [workspaceId, from, to];
  const providers = providersForSourceType(params.sourceType);
  if (providers) appendProviderListFilter(conditions, values, providers, "t.");
  if (params.excludeTransfers) appendTransferCategoryExclusion(conditions, "t.");
  return getDb()
    .prepare(
      `SELECT
         COALESCE(t.category_id, 0) as categoryId,
         COALESCE(c.name, 'Uncategorized') as name,
         COALESCE(c.color, '#B5B3AC') as color,
         SUM(-t.charged_amount) as amount,
         COUNT(*) as count
       FROM transactions t
       LEFT JOIN categories c ON t.category_id = c.id
       WHERE ${conditions.join(" AND ")}
       GROUP BY t.category_id
       ORDER BY amount DESC`
    )
    .all(...values) as CategoryBreakdown[];
}

export interface CategorySpend {
  categoryId: number;
  amount: number;
  count: number;
}

export function getCategorySpendInRange(
  workspaceId: number,
  from: string,
  to: string,
  params: SpendingMetricParams = {}
): CategorySpend[] {
  const conditions = [
    "workspace_id = ?",
    "date >= ?",
    "date <= ?",
    "status = 'completed'",
    "kind = 'expense'",
    "category_id IS NOT NULL",
  ];
  const values: (string | number)[] = [workspaceId, from, to];
  const providers = providersForSourceType(params.sourceType);
  if (providers) appendProviderListFilter(conditions, values, providers);
  if (params.excludeTransfers) appendTransferCategoryExclusion(conditions);
  return getDb()
    .prepare(
      `SELECT category_id as categoryId,
              SUM(-charged_amount) as amount,
              COUNT(*) as count
       FROM transactions
       WHERE ${conditions.join(" AND ")}
       GROUP BY category_id`
    )
    .all(...values) as CategorySpend[];
}

export interface MonthlyCategorySpend {
  month: string;
  categoryId: number;
  categoryName: string;
  amount: number;
}

export interface MonthlyBankSpend {
  month: string;
  amount: number;
}

export function getCompletedExpenseMonths(
  workspaceId: number,
  months: string[]
): string[] {
  if (months.length === 0) return [];
  const placeholders = months.map(() => "?").join(",");
  const rows = getDb()
    .prepare(
      `SELECT DISTINCT strftime('%Y-%m', date) as month
       FROM transactions
       WHERE workspace_id = ?
         AND status = 'completed'
         AND kind = 'expense'
         AND strftime('%Y-%m', date) IN (${placeholders})
       ORDER BY month ASC`
    )
    .all(workspaceId, ...months) as { month: string }[];
  return rows.map((row) => row.month);
}

export function getAvailableCompletedExpenseMonths(
  workspaceId: number,
  beforeMonth: string
): string[] {
  const rows = getDb()
    .prepare(
      `SELECT DISTINCT strftime('%Y-%m', date) as month
       FROM transactions
       WHERE workspace_id = ?
         AND status = 'completed'
         AND kind = 'expense'
         AND strftime('%Y-%m', date) < ?
       ORDER BY month ASC`
    )
    .all(workspaceId, beforeMonth) as { month: string }[];
  return rows.map((row) => row.month);
}

export function getMonthlyCategorySpend(
  workspaceId: number,
  months: string[]
): MonthlyCategorySpend[] {
  if (months.length === 0) return [];
  const placeholders = months.map(() => "?").join(",");
  return getDb()
    .prepare(
      `SELECT strftime('%Y-%m', t.date) as month,
              t.category_id as categoryId,
              c.name as categoryName,
              SUM(-t.charged_amount) as amount
       FROM transactions t
       JOIN categories c ON t.category_id = c.id
       WHERE t.workspace_id = ?
         AND t.status = 'completed'
         AND t.kind = 'expense'
         AND t.category_id IS NOT NULL
         AND strftime('%Y-%m', t.date) IN (${placeholders})
       GROUP BY month, t.category_id, c.name
       ORDER BY month ASC, amount DESC`
    )
    .all(workspaceId, ...months) as MonthlyCategorySpend[];
}

export function getMonthlyBankSpend(
  workspaceId: number,
  months: string[]
): MonthlyBankSpend[] {
  if (months.length === 0) return [];
  const monthPlaceholders = months.map(() => "?").join(",");
  const providerPlaceholders = BANK_TRANSACTION_PROVIDERS.map(() => "?").join(",");
  return getDb()
    .prepare(
      `SELECT strftime('%Y-%m', date) as month,
              SUM(-charged_amount) as amount
       FROM transactions
       WHERE workspace_id = ?
         AND status = 'completed'
         AND kind = 'expense'
         AND provider IN (${providerPlaceholders})
         AND strftime('%Y-%m', date) IN (${monthPlaceholders})
       GROUP BY month
       ORDER BY month ASC`
    )
    .all(workspaceId, ...BANK_TRANSACTION_PROVIDERS, ...months) as MonthlyBankSpend[];
}

export interface UncategorizedSpend {
  amount: number;
  count: number;
}

export interface CategorySignedIncome {
  amount: number;
  count: number;
}

export function getUncategorizedSpendInRange(
  workspaceId: number,
  from: string,
  to: string,
  params: { sourceType?: TransactionSourceType } = {}
): UncategorizedSpend {
  const conditions = [
    "workspace_id = ?",
    "date >= ?",
    "date <= ?",
    "status = 'completed'",
    "kind = 'expense'",
    "category_id IS NULL",
  ];
  const values: (string | number)[] = [workspaceId, from, to];
  const providers = providersForSourceType(params.sourceType);
  if (providers) appendProviderListFilter(conditions, values, providers);
  const row = getDb()
    .prepare(
      `SELECT COALESCE(SUM(-charged_amount), 0) as amount,
              COUNT(*) as count
       FROM transactions
       WHERE ${conditions.join(" AND ")}`
    )
    .get(...values) as UncategorizedSpend;
  return row;
}

export function getUncategorizedNeedsReviewCount(
  workspaceId: number,
  from: string,
  to: string,
  params: { sourceType?: TransactionSourceType } = {}
): number {
  const conditions = [
    "workspace_id = ?",
    "date >= ?",
    "date <= ?",
    "status = 'completed'",
    "kind = 'expense'",
    "category_id IS NULL",
    "needs_review = 1",
  ];
  const values: (string | number)[] = [workspaceId, from, to];
  const providers = providersForSourceType(params.sourceType);
  if (providers) appendProviderListFilter(conditions, values, providers);
  const row = getDb()
    .prepare(
      `SELECT COUNT(*) as count
       FROM transactions
       WHERE ${conditions.join(" AND ")}`
    )
    .get(...values) as { count: number };
  return row.count;
}

export function getIncomeCategorySignedSumInRange(
  workspaceId: number,
  categoryId: number,
  from: string,
  to: string,
  params: { sourceType?: TransactionSourceType } = {}
): CategorySignedIncome {
  const conditions = [
    "workspace_id = ?",
    "category_id = ?",
    "date >= ?",
    "date <= ?",
    "status = 'completed'",
    "kind = 'income'",
  ];
  const values: (string | number)[] = [workspaceId, categoryId, from, to];
  const providers = providersForSourceType(params.sourceType);
  if (providers) appendProviderListFilter(conditions, values, providers);
  const row = getDb()
    .prepare(
      `SELECT COALESCE(SUM(charged_amount), 0) as amount,
              COUNT(*) as count
       FROM transactions
       WHERE ${conditions.join(" AND ")}`
    )
    .get(...values) as CategorySignedIncome;
  return row;
}

export function getIncomeNeedsReviewCountByCategory(
  workspaceId: number,
  categoryId: number,
  from: string,
  to: string,
  params: { sourceType?: TransactionSourceType } = {}
): number {
  const conditions = [
    "workspace_id = ?",
    "category_id = ?",
    "date >= ?",
    "date <= ?",
    "status = 'completed'",
    "kind = 'income'",
    "needs_review = 1",
  ];
  const values: (string | number)[] = [workspaceId, categoryId, from, to];
  const providers = providersForSourceType(params.sourceType);
  if (providers) appendProviderListFilter(conditions, values, providers);
  const row = getDb()
    .prepare(
      `SELECT COUNT(*) as count
       FROM transactions
       WHERE ${conditions.join(" AND ")}`
    )
    .get(...values) as { count: number };
  return row.count;
}

export function getTopUncategorizedMerchant(
  workspaceId: number,
  from: string,
  to: string,
  params: { sourceType?: TransactionSourceType } = {}
): string | null {
  const conditions = [
    "workspace_id = ?",
    "date >= ?",
    "date <= ?",
    "status = 'completed'",
    "kind = 'expense'",
    "category_id IS NULL",
  ];
  const values: (string | number)[] = [workspaceId, from, to];
  const providers = providersForSourceType(params.sourceType);
  if (providers) appendProviderListFilter(conditions, values, providers);
  const row = getDb()
    .prepare(
      `SELECT description as merchant
       FROM transactions
       WHERE ${conditions.join(" AND ")}
       GROUP BY description
       ORDER BY SUM(-charged_amount) DESC, COUNT(*) DESC
       LIMIT 1`
    )
    .get(...values) as { merchant: string } | undefined;
  return row?.merchant ?? null;
}

export interface CategoryTopMerchant {
  categoryId: number;
  merchant: string;
  amount: number;
}

export function getTopMerchantPerCategory(
  workspaceId: number,
  from: string,
  to: string,
  params: SpendingMetricParams = {}
): CategoryTopMerchant[] {
  const conditions = [
    "workspace_id = ?",
    "date >= ?",
    "date <= ?",
    "status = 'completed'",
    "kind = 'expense'",
    "category_id IS NOT NULL",
  ];
  const values: (string | number)[] = [workspaceId, from, to];
  const providers = providersForSourceType(params.sourceType);
  if (providers) appendProviderListFilter(conditions, values, providers);
  if (params.excludeTransfers) appendTransferCategoryExclusion(conditions);
  return getDb()
    .prepare(
      `SELECT category_id as categoryId, description as merchant, amount
       FROM (
         SELECT category_id, description, SUM(-charged_amount) as amount,
                ROW_NUMBER() OVER (PARTITION BY category_id ORDER BY SUM(-charged_amount) DESC) as rn
         FROM transactions
         WHERE ${conditions.join(" AND ")}
         GROUP BY category_id, description
       )
       WHERE rn = 1`
    )
    .all(...values) as CategoryTopMerchant[];
}

export interface DailySpendPoint {
  date: string;
  amount: number;
}

export function getCategorySpendByDay(
  workspaceId: number,
  categoryId: number,
  from: string,
  to: string,
  kind: "expense" | "income" = "expense"
): DailySpendPoint[] {
  const amountExpr =
    kind === "income" ? "t.charged_amount" : "-t.charged_amount";
  return getDb()
    .prepare(
      `WITH RECURSIVE days(d) AS (
         SELECT date(?)
         UNION ALL
         SELECT date(d, '+1 day') FROM days WHERE d < date(?)
        )
        SELECT days.d as date,
               COALESCE(SUM(${amountExpr}), 0) as amount
        FROM days
        LEFT JOIN transactions t
          ON substr(t.date, 1, 10) = days.d
          AND t.workspace_id = ?
          AND t.category_id = ?
          AND t.kind = ?
          AND t.status = 'completed'
        GROUP BY days.d
        ORDER BY days.d ASC`
    )
    .all(from, to, workspaceId, categoryId, kind) as DailySpendPoint[];
}

export interface TopMerchantForCategory {
  merchant: string;
  amount: number;
  count: number;
}

export function getTopMerchantsForCategory(
  workspaceId: number,
  categoryId: number,
  from: string,
  to: string,
  limit = 8,
  kind: "expense" | "income" = "expense"
): TopMerchantForCategory[] {
  const amountExpr = kind === "income" ? "charged_amount" : "-charged_amount";
  return getDb()
    .prepare(
      `SELECT description as merchant,
              SUM(${amountExpr}) as amount,
              COUNT(*) as count
       FROM transactions
       WHERE workspace_id = ? AND category_id = ?
          AND date >= ? AND date <= ?
          AND status = 'completed'
          AND kind = ?
       GROUP BY description
        ORDER BY ABS(amount) DESC
       LIMIT ?`
    )
    .all(workspaceId, categoryId, from, to, kind, limit) as TopMerchantForCategory[];
}

export function getPeriodTotal(
  workspaceId: number,
  from: string,
  to: string,
  params: SpendingMetricParams = {}
): number {
  const conditions = [
    "workspace_id = ?",
    "date >= ?",
    "date <= ?",
    "status = 'completed'",
    "kind = 'expense'",
  ];
  const values: (string | number)[] = [workspaceId, from, to];
  const providers = providersForSourceType(params.sourceType);
  if (providers) appendProviderListFilter(conditions, values, providers);
  if (params.excludeTransfers) appendTransferCategoryExclusion(conditions);
  const row = getDb()
    .prepare(
      `SELECT COALESCE(SUM(-charged_amount), 0) as total
       FROM transactions
       WHERE ${conditions.join(" AND ")}`
    )
    .get(...values) as { total: number };
  return row.total;
}

export function getPeriodCount(
  workspaceId: number,
  from: string,
  to: string,
  params: SpendingMetricParams = {}
): number {
  const conditions = [
    "workspace_id = ?",
    "date >= ?",
    "date <= ?",
    "status = 'completed'",
    "kind = 'expense'",
  ];
  const values: (string | number)[] = [workspaceId, from, to];
  const providers = providersForSourceType(params.sourceType);
  if (providers) appendProviderListFilter(conditions, values, providers);
  if (params.excludeTransfers) appendTransferCategoryExclusion(conditions);
  const row = getDb()
    .prepare(
      `SELECT COUNT(*) as count
       FROM transactions
       WHERE ${conditions.join(" AND ")}`
    )
    .get(...values) as { count: number };
  return row.count;
}

interface TransactionRow {
  id: number;
  account_number: string;
  date: string;
  processed_date: string;
  original_amount: number;
  original_currency: string;
  charged_amount: number;
  charged_currency: string | null;
  description: string;
  memo: string | null;
  type: string;
  status: string;
  identifier: string | null;
  installment_number: number | null;
  installment_total: number | null;
  category_id: number | null;
  category_source: string | null;
  ai_confidence: number | null;
  provider: string;
  credential_id: number | null;
  sync_run_id: number;
  kind: string;
  needs_review: number;
  is_excluded: number;
  created_at: string;
  updated_at: string;
  category_name?: string | null;
  category_color?: string | null;
  account_label?: string | null;
}

function mapTransactionRow(row: unknown): TransactionWithCategory {
  const r = row as TransactionRow;
  return {
    id: r.id,
    accountNumber: r.account_number,
    date: r.date,
    processedDate: r.processed_date,
    originalAmount: r.original_amount,
    originalCurrency: r.original_currency,
    chargedAmount: r.charged_amount,
    chargedCurrency: r.charged_currency,
    description: r.description,
    memo: r.memo,
    type: r.type as "normal" | "installments",
    status: r.status as "completed" | "pending",
    identifier: r.identifier,
    installmentNumber: r.installment_number,
    installmentTotal: r.installment_total,
    categoryId: r.category_id,
    categorySource: r.category_source as "ai" | "user" | null,
    aiConfidence: r.ai_confidence,
    provider: r.provider,
    credentialId: r.credential_id ?? null,
    accountLabel: r.account_label ?? null,
    syncRunId: r.sync_run_id,
    kind: r.kind as "expense" | "income" | "transfer",
    naturalKind: detectKind(r.description, r.provider, r.charged_amount),
    needsReview: r.needs_review === 1,
    isExcluded: r.is_excluded === 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    categoryName: r.category_name ?? null,
    categoryColor: r.category_color ?? null,
  };
}

export function setTransactionKind(
  workspaceId: number,
  id: number,
  kind: "expense" | "income" | "transfer"
): void {
  getDb()
    .prepare(
      `UPDATE transactions
       SET kind = ?, updated_at = datetime('now')
       WHERE workspace_id = ? AND id = ?`
    )
    .run(kind, workspaceId, id);
}

export function setTransactionNeedsReview(
  workspaceId: number,
  id: number,
  value: boolean
): void {
  getDb()
    .prepare(
      `UPDATE transactions
       SET needs_review = ?, updated_at = datetime('now')
       WHERE workspace_id = ? AND id = ?`
    )
    .run(value ? 1 : 0, workspaceId, id);
}

interface TransactionContext {
  id: number;
  description: string;
  categoryId: number | null;
  categorySource: "ai" | "user" | null;
  kind: "expense" | "income" | "transfer";
  dedupHash: string;
  categoryDecidedAt: string | null;
}

export function getTransactionContext(
  workspaceId: number,
  id: number
): TransactionContext | null {
  const row = getDb()
    .prepare(
      `SELECT id, description, category_id as categoryId,
              category_source as categorySource, kind,
              dedup_hash as dedupHash, category_decided_at as categoryDecidedAt
       FROM transactions WHERE workspace_id = ? AND id = ?`
    )
    .get(workspaceId, id) as TransactionContext | undefined;
  return row ?? null;
}

export function setCategoryDecidedAt(
  workspaceId: number,
  id: number,
  at: string
): void {
  getDb()
    .prepare(
      `UPDATE transactions SET category_decided_at = ?
       WHERE workspace_id = ? AND id = ?`
    )
    .run(at, workspaceId, id);
}

export function batchSetNeedsReview(
  workspaceId: number,
  updates: { id: number; needsReview: boolean }[]
): void {
  if (updates.length === 0) return;
  const db = getDb();
  const stmt = db.prepare(
    `UPDATE transactions
     SET needs_review = ?, updated_at = datetime('now')
     WHERE workspace_id = ? AND id = ?`
  );
  db.transaction(() => {
    for (const { id, needsReview } of updates) {
      stmt.run(needsReview ? 1 : 0, workspaceId, id);
    }
  })();
}

export function countExistingDedupHashes(
  workspaceId: number,
  hashes: string[]
): Map<string, number> {
  if (hashes.length === 0) return new Map();
  const unique = [...new Set(hashes)];
  const placeholders = unique.map(() => "?").join(",");
  const rows = getDb()
    .prepare(
      `SELECT dedup_hash as hash, COUNT(*) as count
       FROM transactions
       WHERE workspace_id = ? AND dedup_hash IN (${placeholders})
       GROUP BY dedup_hash`
    )
    .all(workspaceId, ...unique) as { hash: string; count: number }[];
  return new Map(rows.map((row) => [row.hash, row.count]));
}

export interface NeedsReviewCount {
  categoryId: number;
  count: number;
}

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

export interface TransactionsSummaryParams {
  /** @deprecated Use credentialIds */
  credentialId?: number;
  credentialIds?: number[];
  sourceType?: TransactionSourceType;
}

export function getTransactionsSummary(
  workspaceId: number,
  from: string,
  to: string,
  params: TransactionsSummaryParams = {}
): TransactionsSummary {
  const db = getDb();
  const baseConditions = [
    "workspace_id = ?",
    "date >= ?",
    "date <= ?",
    "status = 'completed'",
  ];
  const baseValues: (string | number)[] = [workspaceId, from, to];
  const sourceProviders = providersForSourceType(params.sourceType);
  if (sourceProviders) {
    appendProviderListFilter(baseConditions, baseValues, sourceProviders);
  }
  const summaryCredentialIds =
    params.credentialIds && params.credentialIds.length > 0
      ? params.credentialIds
      : params.credentialId != null
        ? [params.credentialId]
        : undefined;
  appendCredentialIdsFilter(baseConditions, baseValues, summaryCredentialIds);
  const baseWhere = baseConditions.join(" AND ");
  const moneyMetricWhere = `${baseWhere} AND NOT EXISTS (
    SELECT 1 FROM categories c
    WHERE c.id = transactions.category_id
      AND c.workspace_id = transactions.workspace_id
      AND c.name = 'Transfers'
  )`;

  const incomeAgg = db
    .prepare(
      `SELECT COALESCE(SUM(charged_amount), 0) as total, COUNT(*) as count
       FROM transactions
       WHERE ${moneyMetricWhere} AND kind = 'income'`
    )
    .get(...baseValues) as { total: number; count: number };

  const expenseAgg = db
    .prepare(
      `SELECT COALESCE(SUM(-charged_amount), 0) as total, COUNT(*) as count
       FROM transactions
       WHERE ${moneyMetricWhere} AND kind = 'expense'`
    )
    .get(...baseValues) as { total: number; count: number };

  const pickLargest = (sign: "income" | "expense"): TransactionWithCategory | null => {
    const tConditions = [
      "t.workspace_id = ?",
      "t.date >= ?",
      "t.date <= ?",
      "t.status = 'completed'",
      "t.kind = ?",
      `NOT EXISTS (
        SELECT 1 FROM categories c
        WHERE c.id = t.category_id
          AND c.workspace_id = t.workspace_id
          AND c.name = 'Transfers'
      )`,
    ];
    const tValues: (string | number)[] = [workspaceId, from, to, sign];
    if (sourceProviders) {
      appendProviderListFilter(tConditions, tValues, sourceProviders, "t.");
    }
    appendCredentialIdsFilter(tConditions, tValues, summaryCredentialIds, "t.");
    const row = db
      .prepare(
        `${TRANSACTION_LIST_SELECT}
         WHERE ${tConditions.join(" AND ")}
         ORDER BY ${sign === "income" ? "t.charged_amount" : "-t.charged_amount"} DESC, t.id DESC
         LIMIT 1`
      )
      .get(...tValues);
    return row ? mapTransactionRow(row) : null;
  };

  const topMerchantsRows = db
    .prepare(
      `SELECT description,
              SUM(-charged_amount) as total,
              COUNT(*) as count
       FROM transactions
       WHERE ${moneyMetricWhere} AND kind = 'expense'
       GROUP BY description
       ORDER BY total DESC
       LIMIT 5`
    )
    .all(...baseValues) as { description: string; total: number; count: number }[];

  const pendingReview = db
    .prepare(
      `SELECT COUNT(*) as count
       FROM transactions
       WHERE ${baseWhere} AND needs_review = 1`
    )
    .get(...baseValues) as { count: number };

  const totals = combineTransactionPageSummaryTotals({
    income: incomeAgg,
    expense: expenseAgg,
  });

  return {
    income: {
      total: totals.income.total,
      count: totals.income.count,
      largest: pickLargest("income"),
    },
    expense: {
      total: totals.expense.total,
      count: totals.expense.count,
      largest: pickLargest("expense"),
    },
    net: totals.net,
    topMerchants: topMerchantsRows,
    pendingReviewCount: pendingReview.count,
  };
}

export function getNeedsReviewCountByCategory(
  workspaceId: number,
  from: string,
  to: string,
  params: { sourceType?: TransactionSourceType } = {}
): NeedsReviewCount[] {
  const conditions = [
    "workspace_id = ?",
    "date >= ?",
    "date <= ?",
    "status = 'completed'",
    "kind = 'expense'",
    "needs_review = 1",
    "category_id IS NOT NULL",
  ];
  const values: (string | number)[] = [workspaceId, from, to];
  const providers = providersForSourceType(params.sourceType);
  if (providers) appendProviderListFilter(conditions, values, providers);
  return getDb()
    .prepare(
      `SELECT category_id as categoryId, COUNT(*) as count
       FROM transactions
       WHERE ${conditions.join(" AND ")}
       GROUP BY category_id`
    )
    .all(...values) as NeedsReviewCount[];
}
