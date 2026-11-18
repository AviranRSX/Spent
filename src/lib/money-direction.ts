/**
 * Whether a transaction brought money in. A card refund stays an expense row
 * (it nets against its category) but has a positive amount, so it reads as
 * money in just like income.
 */
export function isMoneyIn(txn: { kind: string; chargedAmount: number }): boolean {
  return txn.kind === "income" || txn.chargedAmount > 0;
}

/** An expense row with money coming back, such as a card refund. */
export function isRefund(txn: { kind: string; chargedAmount: number }): boolean {
  return txn.kind === "expense" && txn.chargedAmount > 0;
}
