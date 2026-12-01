import "server-only";

import { getDb } from "../index";
import {
  amountKey,
  isRuleEndingSoon,
  ruleMatches,
  type CategorizationRule,
  type CategorizationRuleView,
} from "@/lib/categorization-rules";
import type { EndingRule } from "@/lib/types";
import { normalizeMerchant } from "@/server/lib/merchant-memory";
import { applyCategoryDecision } from "@/server/lib/category-decisions";

export type { EndingRule } from "@/lib/types";

export type RuleErrorReason =
  | "not_found"
  | "category_not_found"
  | "cross_kind_not_signed"
  | "empty_description"
  | "invalid_range";

/** A rule could not be created; `reason` maps to a 400 or 404 in the route. */
export class RuleError extends Error {
  readonly reason: RuleErrorReason;
  constructor(reason: RuleErrorReason) {
    super(`Cannot create rule: ${reason}`);
    this.name = "RuleError";
    this.reason = reason;
  }
}

// Half an agora: amounts that round to the same 2-decimal key always pass.
const AMOUNT_EPSILON = 0.006;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const RULE_COLUMNS = `id, merchant_key AS merchantKey, amount, category_id AS categoryId,
  valid_from AS validFrom, valid_until AS validUntil,
  end_dismissed AS endDismissed, created_at AS createdAt`;

type RuleRow = Omit<CategorizationRule, "endDismissed"> & { endDismissed: number };

function toRule(row: RuleRow): CategorizationRule {
  return { ...row, endDismissed: Boolean(row.endDismissed) };
}

export function listRules(workspaceId: number): CategorizationRule[] {
  const rows = getDb()
    .prepare(
      `SELECT ${RULE_COLUMNS} FROM categorization_rules
       WHERE workspace_id = ? ORDER BY created_at, id`
    )
    .all(workspaceId) as RuleRow[];
  return rows.map(toRule);
}

function getRule(workspaceId: number, id: number): CategorizationRule | null {
  const row = getDb()
    .prepare(`SELECT ${RULE_COLUMNS} FROM categorization_rules WHERE workspace_id = ? AND id = ?`)
    .get(workspaceId, id) as RuleRow | undefined;
  return row ? toRule(row) : null;
}

export function findMatchingRule(
  workspaceId: number,
  description: string,
  chargedAmount: number,
  date: string
): CategorizationRule | null {
  const merchantKey = normalizeMerchant(description);
  if (!merchantKey) return null;
  const rows = getDb()
    .prepare(
      `SELECT ${RULE_COLUMNS} FROM categorization_rules
       WHERE workspace_id = ? AND merchant_key = ? AND ABS(amount - ?) < ?`
    )
    .all(workspaceId, merchantKey, chargedAmount, AMOUNT_EPSILON) as RuleRow[];
  const row = { merchantKey, chargedAmount, date };
  return rows.map(toRule).find((rule) => ruleMatches(rule, row)) ?? null;
}

interface SourceTransaction {
  id: number;
  description: string;
  chargedAmount: number;
  date: string;
}

function getSourceTransaction(
  workspaceId: number,
  transactionId: number
): SourceTransaction | null {
  const row = getDb()
    .prepare(
      `SELECT id, description, charged_amount AS chargedAmount, date
       FROM transactions WHERE workspace_id = ? AND id = ?`
    )
    .get(workspaceId, transactionId) as SourceTransaction | undefined;
  return row ?? null;
}

/**
 * Expense and income rows (transfers stay out, as in the import pipeline)
 * other than `excludeId` that the rule would match. Newest first.
 */
function findMatchingTransactions(
  workspaceId: number,
  rule: Pick<CategorizationRule, "merchantKey" | "amount" | "validFrom" | "validUntil">,
  excludeId: number | null
): SourceTransaction[] {
  const candidates = getDb()
    .prepare(
      `SELECT id, description, charged_amount AS chargedAmount, date
       FROM transactions
       WHERE workspace_id = ? AND kind IN ('expense', 'income')
         AND ABS(charged_amount - ?) < ? AND id IS NOT ?
       ORDER BY date DESC, id DESC`
    )
    .all(workspaceId, rule.amount, AMOUNT_EPSILON, excludeId) as SourceTransaction[];
  return candidates.filter((txn) =>
    ruleMatches(rule, {
      merchantKey: normalizeMerchant(txn.description),
      chargedAmount: txn.chargedAmount,
      date: txn.date,
    })
  );
}

function validRange(validFrom: string | null, validUntil: string | null): boolean {
  if (validFrom !== null && !DATE_RE.test(validFrom)) return false;
  if (validUntil !== null && !DATE_RE.test(validUntil)) return false;
  return validFrom === null || validUntil === null || validUntil >= validFrom;
}

/** How many other rows a rule made from this transaction would also file. */
export function countRuleMatches(
  workspaceId: number,
  transactionId: number,
  validFrom: string | null,
  validUntil: string | null
): number {
  const txn = getSourceTransaction(workspaceId, transactionId);
  if (!txn) return 0;
  const merchantKey = normalizeMerchant(txn.description);
  if (!merchantKey) return 0;
  return findMatchingTransactions(
    workspaceId,
    { merchantKey, amount: txn.chargedAmount, validFrom, validUntil },
    txn.id
  ).length;
}

/**
 * Creates (or replaces) the rule for this transaction's description and
 * amount, files the transaction under the category, and with `applyToPast`
 * files every other matching row in range too. `applied` counts those other
 * rows. Rules never write merchant memory or corrections. Throws RuleError.
 */
export function createRule(
  workspaceId: number,
  input: {
    transactionId: number;
    categoryId: number;
    validFrom: string | null;
    validUntil: string | null;
    applyToPast: boolean;
  }
): { rule: CategorizationRule; applied: number } {
  if (!validRange(input.validFrom, input.validUntil)) {
    throw new RuleError("invalid_range");
  }
  const db = getDb();
  return db.transaction(() => {
    const txn = getSourceTransaction(workspaceId, input.transactionId);
    if (!txn) throw new RuleError("not_found");
    const merchantKey = normalizeMerchant(txn.description);
    if (!merchantKey) throw new RuleError("empty_description");

    const decision = applyCategoryDecision(workspaceId, txn.id, input.categoryId, {
      learn: false,
    });
    if (!decision.ok) throw new RuleError(decision.reason);

    const amount = Number(amountKey(txn.chargedAmount));
    const { id } = db
      .prepare(
        `INSERT INTO categorization_rules
           (workspace_id, merchant_key, amount, category_id, valid_from, valid_until)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, merchant_key, amount) DO UPDATE SET
           category_id = excluded.category_id,
           valid_from = excluded.valid_from,
           valid_until = excluded.valid_until,
           end_dismissed = 0
         RETURNING id`
      )
      .get(
        workspaceId,
        merchantKey,
        amount,
        input.categoryId,
        input.validFrom,
        input.validUntil
      ) as { id: number };
    const rule = getRule(workspaceId, id);
    if (!rule) throw new RuleError("not_found");

    let applied = 0;
    if (input.applyToPast) {
      for (const match of findMatchingTransactions(workspaceId, rule, txn.id)) {
        const result = applyCategoryDecision(workspaceId, match.id, rule.categoryId, {
          learn: false,
        });
        if (result.ok) applied += 1;
      }
    }
    return { rule, applied };
  })();
}

/** Moves the end date and asks again from 30 days before it. */
export function extendRule(workspaceId: number, id: number, validUntil: string): boolean {
  if (!DATE_RE.test(validUntil)) return false;
  const result = getDb()
    .prepare(
      `UPDATE categorization_rules SET valid_until = ?, end_dismissed = 0
       WHERE workspace_id = ? AND id = ? AND (valid_from IS NULL OR valid_from <= ?)`
    )
    .run(validUntil, workspaceId, id, validUntil);
  return result.changes > 0;
}

/** "Let it end": the rule keeps its end date but stops asking for attention. */
export function dismissRuleEnd(workspaceId: number, id: number): boolean {
  const result = getDb()
    .prepare(
      "UPDATE categorization_rules SET end_dismissed = 1 WHERE workspace_id = ? AND id = ?"
    )
    .run(workspaceId, id);
  return result.changes > 0;
}

export function deleteRule(workspaceId: number, id: number): boolean {
  const result = getDb()
    .prepare("DELETE FROM categorization_rules WHERE workspace_id = ? AND id = ?")
    .run(workspaceId, id);
  return result.changes > 0;
}

function newestDescription(workspaceId: number, rule: CategorizationRule): string {
  const newest = findMatchingTransactions(
    workspaceId,
    { ...rule, validFrom: null, validUntil: null },
    null
  )[0];
  return newest?.description ?? rule.merchantKey;
}

function categoryLookup(workspaceId: number): Map<number, { name: string; kind: "expense" | "income" }> {
  return new Map(
    (
      getDb()
        .prepare("SELECT id, name, kind FROM categories WHERE workspace_id = ?")
        .all(workspaceId) as { id: number; name: string; kind: "expense" | "income" }[]
    ).map((c) => [c.id, { name: c.name, kind: c.kind }])
  );
}

/** Every rule with a readable description and category, for the settings list. */
export function listRuleViews(workspaceId: number, today: string): CategorizationRuleView[] {
  const rules = listRules(workspaceId);
  if (rules.length === 0) return [];
  const categories = categoryLookup(workspaceId);
  return rules.map((rule) => {
    const category = categories.get(rule.categoryId);
    return {
      ...rule,
      description: newestDescription(workspaceId, rule),
      categoryName: category?.name ?? "",
      categoryKind: category?.kind ?? "expense",
      endingSoon: isRuleEndingSoon(rule, today),
    };
  });
}

export function getEndingRules(workspaceId: number, today: string): EndingRule[] {
  const ending = listRules(workspaceId).filter((rule) => isRuleEndingSoon(rule, today));
  if (ending.length === 0) return [];
  const categories = categoryLookup(workspaceId);
  return ending
    .map((rule) => ({
      id: rule.id,
      description: newestDescription(workspaceId, rule),
      amount: rule.amount,
      categoryId: rule.categoryId,
      categoryName: categories.get(rule.categoryId)?.name ?? "",
      validUntil: rule.validUntil as string,
    }))
    .sort((a, b) => a.validUntil.localeCompare(b.validUntil) || a.id - b.id);
}
