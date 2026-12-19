import "server-only";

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
 * timestamp still counts on its day). Rows whose natural kind is `transfer`
 * are left out and counted. `category_source` is 'ai' or 'user' by schema;
 * anything other than 'ai' (including NULL) counts as 'user'.
 */
export function loadGoldSet(opts: {
  workspaceId: number;
  until: string;
  providers: string[];
  excludeIds: number[];
  leumiInfo?: Map<number, string>;
}): { rows: GoldRow[]; excludedNaturalTransfer: number } {
  if (opts.providers.length === 0) return { rows: [], excludedNaturalTransfer: 0 };

  const placeholders = opts.providers.map(() => "?").join(", ");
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
          AND substr(t.date, 1, 10) <= ?
          AND t.provider IN (${placeholders})
        ORDER BY t.id`
    )
    .all(opts.workspaceId, opts.until, ...opts.providers) as GoldQueryRow[];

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
    });
  }
  return { rows, excludedNaturalTransfer };
}
