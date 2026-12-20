import "server-only";

import { getTransactionSourceType } from "../../lib/transaction-source-types";
import { getDb } from "../db/index";
import { normalizeMerchant } from "../lib/merchant-normalization";
import { detectKind } from "../lib/transfers";

export interface GoldRow {
  id: number;
  provider: string;
  date: string;
  description: string;
  memo: string | null;
  chargedAmount: number;
  /** Raw `original_currency`, as production sends it to the AI. */
  currency: string;
  naturalKind: "expense" | "income";
  gold: string;
  goldCategoryId: number;
  categorySource: "ai" | "user";
  normalizedDescription: string;
  details: string | null;
  /** Card by provider (`getTransactionSourceType`); any other provider is bank. */
  source: "bank" | "card";
  /** Sampling weight (1 / inclusion probability): 1 unless `meta` gives one. */
  weight: number;
  stratum: string | null;
}

export interface GoldRowMeta {
  weight: number;
  stratum: string;
}

interface GoldQueryRow {
  id: number;
  provider: string;
  date: string;
  description: string;
  memo: string | null;
  chargedAmount: number;
  currency: string;
  goldCategoryId: number;
  categorySource: string | null;
  gold: string;
}

/**
 * Read-only load of the labeled rows the benchmark scores against: completed,
 * categorized, non-transfer rows of the listed providers up to `until`
 * (inclusive, compared on the first 10 characters of `date` so a stored
 * timestamp still counts on its day). With `ids`, exactly those rows load
 * instead, with no provider or date filter (the card sample is chosen by id).
 * Rows whose natural kind is `transfer` are left out and counted.
 * `category_source` is 'ai' or 'user' by schema; anything other than 'ai'
 * (including NULL) counts as 'user'.
 */
export function loadGoldSet(opts: {
  workspaceId: number;
  until: string;
  providers: string[];
  excludeIds: number[];
  leumiInfo?: Map<number, string>;
  ids?: number[];
  meta?: Map<number, GoldRowMeta>;
}): { rows: GoldRow[]; excludedNaturalTransfer: number } {
  const byIds = opts.ids !== undefined;
  if (byIds ? opts.ids!.length === 0 : opts.providers.length === 0) {
    return { rows: [], excludedNaturalTransfer: 0 };
  }

  // json_each keeps a long id list clear of SQLite's bound-parameter limit.
  const filter = byIds
    ? { sql: "AND t.id IN (SELECT value FROM json_each(?))", params: [JSON.stringify(opts.ids)] }
    : {
        sql: `AND substr(t.date, 1, 10) <= ?
          AND t.provider IN (${opts.providers.map(() => "?").join(", ")})`,
        params: [opts.until, ...opts.providers],
      };
  const found = getDb()
    .prepare(
      `SELECT t.id, t.provider, t.date, t.description, t.memo,
              t.charged_amount AS chargedAmount, t.original_currency AS currency,
              t.category_id AS goldCategoryId, t.category_source AS categorySource,
              c.name AS gold
         FROM transactions t
         JOIN categories c ON c.id = t.category_id
        WHERE t.workspace_id = ?
          AND t.category_id IS NOT NULL
          AND t.kind != 'transfer'
          AND t.status = 'completed'
          ${filter.sql}
        ORDER BY t.id`
    )
    .all(opts.workspaceId, ...filter.params) as GoldQueryRow[];

  const excluded = new Set(opts.excludeIds);
  const rows: GoldRow[] = [];
  let excludedNaturalTransfer = 0;
  for (const row of found) {
    if (excluded.has(row.id)) continue;
    const naturalKind = detectKind(row.description, row.provider, row.chargedAmount);
    if (naturalKind === "transfer") {
      excludedNaturalTransfer += 1;
      continue;
    }
    rows.push({
      id: row.id,
      provider: row.provider,
      date: row.date,
      description: row.description,
      memo: row.memo,
      chargedAmount: row.chargedAmount,
      currency: row.currency,
      naturalKind,
      gold: row.gold,
      goldCategoryId: row.goldCategoryId,
      categorySource: row.categorySource === "ai" ? "ai" : "user",
      normalizedDescription: normalizeMerchant(row.description),
      details: opts.leumiInfo?.get(row.id) ?? null,
      source: getTransactionSourceType(row.provider) === "card" ? "card" : "bank",
      weight: opts.meta?.get(row.id)?.weight ?? 1,
      stratum: opts.meta?.get(row.id)?.stratum ?? null,
    });
  }
  return { rows, excludedNaturalTransfer };
}
