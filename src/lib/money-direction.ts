/**
 * Whether a transaction brought money in, read from the amount's sign. A card
 * refund stays an expense row but has a positive amount, so it reads as money
 * in. A negative row in a signed income category (a rent rebate) is income by
 * kind but money out.
 */
export function isMoneyIn(txn: { kind: string; chargedAmount: number }): boolean {
  return txn.chargedAmount > 0;
}

/** An income row with money going out, such as a rent rebate in a signed income category. */
export function isIncomeReversal(txn: { kind: string; chargedAmount: number }): boolean {
  return txn.kind === "income" && txn.chargedAmount < 0;
}

/** An expense row with money coming back, such as a card refund. */
export function isRefund(txn: { kind: string; chargedAmount: number }): boolean {
  return txn.kind === "expense" && txn.chargedAmount > 0;
}
