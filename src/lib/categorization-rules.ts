/**
 * A rule files every row with this normalized description and this exact
 * signed amount under one category, optionally within a date range.
 */
export interface CategorizationRule {
  id: number;
  merchantKey: string;
  amount: number;
  categoryId: number;
  /** YYYY-MM-DD, inclusive; null = no start. */
  validFrom: string | null;
  /** YYYY-MM-DD, inclusive; null = no end. */
  validUntil: string | null;
  /** The user chose to let the rule end, so it no longer asks for attention. */
  endDismissed: boolean;
  createdAt: string;
}

export const RULE_ENDING_LEAD_DAYS = 30;

/** Amounts compare rounded to agorot so float noise never breaks a match. */
export function amountKey(n: number): string {
  const key = n.toFixed(2);
  return key === "-0.00" ? "0.00" : key;
}

export function ruleMatches(
  rule: Pick<CategorizationRule, "merchantKey" | "amount" | "validFrom" | "validUntil">,
  row: { merchantKey: string; chargedAmount: number; date: string }
): boolean {
  if (rule.merchantKey !== row.merchantKey) return false;
  if (amountKey(rule.amount) !== amountKey(row.chargedAmount)) return false;
  const day = row.date.slice(0, 10);
  if (rule.validFrom && day < rule.validFrom) return false;
  if (rule.validUntil && day > rule.validUntil) return false;
  return true;
}

function shiftDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate.slice(0, 10)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** True from `leadDays` before the end date until the user extends or dismisses it. */
export function isRuleEndingSoon(
  rule: Pick<CategorizationRule, "validUntil" | "endDismissed">,
  today: string,
  leadDays = RULE_ENDING_LEAD_DAYS
): boolean {
  if (!rule.validUntil || rule.endDismissed) return false;
  return today.slice(0, 10) >= shiftDays(rule.validUntil, -leadDays);
}

/** A real calendar date written as YYYY-MM-DD. */
export function isIsoDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** A rule as the settings list shows it. */
export interface CategorizationRuleView extends CategorizationRule {
  /** The newest matching transaction's description, or the rule's key. */
  description: string;
  categoryName: string;
  categoryKind: "expense" | "income";
  endingSoon: boolean;
}
