import "server-only";

import { getTransactionSourceType } from "../../lib/transaction-source-types";
import type { TransactionForCategorization } from "./types";

const INSTITUTIONS: Record<string, string> = {
  hapoalim_bank_account: "Hapoalim",
  leumi_bank_account: "Leumi",
  max_bill: "Max",
  isracard_bill: "Isracard",
  cal_bill: "CAL",
};

/** The `source` a variant renders: card by provider, any other provider is bank. */
export function promptSource(provider: string): NonNullable<TransactionForCategorization["source"]> {
  return {
    kind: getTransactionSourceType(provider) === "card" ? "card" : "bank",
    institution: INSTITUTIONS[provider] ?? provider,
  };
}

export interface RenderOptions {
  dedupeSegments: boolean;
  includeDetails: boolean;
  includeDirection: boolean;
  includeSource: boolean;
  includeDayOfMonth: boolean;
}

export const BASELINE_RENDER: RenderOptions = {
  dedupeSegments: false,
  includeDetails: false,
  includeDirection: false,
  includeSource: false,
  includeDayOfMonth: false,
};

const SEGMENT_SEPARATOR = " · ";

function normalizeSegment(text: string): string {
  return text.replace(/[\u200e\u200f]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * Hapoalim descriptions repeat the payee and the memo. Drop a segment when an
 * earlier kept segment already contains it, and drop the memo when the kept
 * description contains it. Normalization is for comparison only.
 */
export function dedupeSegments(
  description: string,
  memo?: string | null
): { description: string; memo: string | null } {
  const kept: string[] = [];
  const keptNormalized: string[] = [];
  for (const segment of description.split("·")) {
    const text = segment.trim();
    const normalized = normalizeSegment(text);
    if (normalized.length === 0) continue;
    if (keptNormalized.some((k) => k.includes(normalized))) continue;
    kept.push(text);
    keptNormalized.push(normalized);
  }
  const keptDescription = kept.join(SEGMENT_SEPARATOR);
  const normalizedMemo = memo ? normalizeSegment(memo) : "";
  const memoRepeated =
    normalizedMemo.length > 0 && normalizeSegment(keptDescription).includes(normalizedMemo);
  return {
    description: keptDescription,
    memo: memo && !memoRepeated ? memo : null,
  };
}

export function renderTransactionLine(
  txn: TransactionForCategorization,
  index: number,
  opts: RenderOptions
): string {
  let description = txn.description;
  let memo = txn.memo ?? null;
  if (opts.dedupeSegments) {
    ({ description, memo } = dedupeSegments(description, memo));
  }

  const signed = txn.signedAmount ?? txn.amount;
  const magnitude = Math.abs(txn.amount).toFixed(2);
  let amountPart = `${txn.currency} ${magnitude}`;
  if (opts.includeDirection) {
    if (txn.source?.kind === "card") {
      // Card exports store purchases negative and refunds positive. A refund
      // is money back on a purchase, not income, so it never renders as "in".
      const direction = signed < 0 ? " (purchase)" : signed > 0 ? " (refund)" : "";
      amountPart = `${magnitude} ${txn.currency}${direction}`;
    } else {
      const direction = signed < 0 ? " (out)" : signed > 0 ? " (in)" : "";
      amountPart = `${signed < 0 ? "-" : ""}${magnitude} ${txn.currency}${direction}`;
    }
  }

  const parts = [`${index}: "${description}"`, amountPart];
  if (opts.includeSource && txn.source) {
    parts.push(`${txn.source.kind}: ${txn.source.institution}`);
  }
  if (opts.includeDayOfMonth && txn.date) {
    const day = Number.parseInt(txn.date.slice(8, 10), 10);
    if (Number.isFinite(day)) parts.push(`day ${day}`);
  }
  if (memo) parts.push(`memo: "${memo}"`);
  if (opts.includeDetails && txn.details) {
    const normalizedDetails = normalizeSegment(txn.details);
    const alreadyShown =
      normalizedDetails.length === 0 ||
      normalizeSegment(description).includes(normalizedDetails) ||
      (memo !== null && normalizeSegment(memo).includes(normalizedDetails));
    if (!alreadyShown) parts.push(`details: "${txn.details}"`);
  }
  return parts.join(" | ");
}
