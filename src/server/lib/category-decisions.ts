import "server-only";

import {
  updateTransactionCategory,
  setTransactionNeedsReview,
  getTransactionContext,
  setCategoryDecidedAt,
  setTransactionKind,
} from "@/server/db/queries/transactions";
import { recordMerchantCategory } from "@/server/lib/merchant-memory";
import { recordCorrection } from "@/server/db/queries/category-corrections";
import { getAllCategories } from "@/server/db/queries/categories";
import { kindForCategory } from "@/lib/category-kind";
import { detectKind } from "@/server/lib/transfers";
import { getDb } from "@/server/db/index";
import { loadTripVersionIndex } from "@/server/lib/trip-version-index";
import { everydayCategoryId } from "@/lib/trips/trip-versions";

/**
 * The user's recategorize decision. Shared by the desktop route and by the
 * phone change-file applier (which passes the phone's edit time as `decidedAt`).
 */
export function applyUserCategory(
  workspaceId: number,
  transactionId: number,
  categoryId: number,
  decidedAt?: string
): { ok: true } | { ok: false; reason: "not_found" | "category_not_found" | "cross_kind_not_signed" } {
  return applyCategoryDecision(workspaceId, transactionId, categoryId, {
    decidedAt,
    learn: true,
  });
}

/**
 * Files a transaction under a category. The row's kind follows the category
 * (transfers stay transfers). `learn` also writes merchant memory and the
 * correction log; rule-driven callers pass false.
 *
 * The row keeps exactly the category picked, trip version or not, but learning
 * always records the everyday category: trip-only labels must not become what
 * the household knows about a merchant.
 */
export function applyCategoryDecision(
  workspaceId: number,
  transactionId: number,
  categoryId: number,
  opts: { decidedAt?: string; learn: boolean }
): { ok: true } | { ok: false; reason: "not_found" | "category_not_found" | "cross_kind_not_signed" } {
  const decidedAt = opts.decidedAt;
  const before = getTransactionContext(workspaceId, transactionId);
  if (!before) return { ok: false, reason: "not_found" };

  const category = getAllCategories(workspaceId).find((c) => c.id === categoryId);
  if (!category) return { ok: false, reason: "category_not_found" };

  // A cross-kind move needs a signed category, unless it only restores the
  // row's natural kind (moving a flipped row back).
  if (
    (before.kind === "expense" || before.kind === "income") &&
    category.kind !== before.kind &&
    !category.signed
  ) {
    const row = getDb()
      .prepare(
        "SELECT provider, charged_amount AS amount FROM transactions WHERE workspace_id = ? AND id = ?"
      )
      .get(workspaceId, transactionId) as { provider: string; amount: number };
    if (detectKind(before.description, row.provider, row.amount) !== category.kind) {
      return { ok: false, reason: "cross_kind_not_signed" };
    }
  }

  updateTransactionCategory(workspaceId, transactionId, categoryId, "user");
  setTransactionNeedsReview(workspaceId, transactionId, false);
  setCategoryDecidedAt(
    workspaceId,
    transactionId,
    decidedAt ?? new Date().toISOString()
  );
  const nextKind = kindForCategory(before.kind, category.kind);
  if (nextKind !== before.kind) {
    setTransactionKind(workspaceId, transactionId, nextKind);
  }

  if (
    opts.learn &&
    (before.kind === "expense" || before.kind === "income") &&
    (category.kind === "expense" || category.kind === "income")
  ) {
    const tripIndex = loadTripVersionIndex(workspaceId);
    const learnedId = everydayCategoryId(categoryId, tripIndex);
    recordMerchantCategory(
      workspaceId,
      before.description,
      learnedId,
      category.kind,
      "user"
    );

    // If the user just overrode an AI-set category, log it as a correction
    // so the categorizer learns not to repeat the mistake on similar merchants.
    // Moving a row only between an everyday category and its trip version is
    // not an AI mistake.
    const aiId =
      before.categoryId != null
        ? everydayCategoryId(before.categoryId, tripIndex)
        : null;
    if (before.categorySource === "ai" && aiId != null && aiId !== learnedId) {
      recordCorrection(
        workspaceId,
        before.description,
        aiId,
        learnedId,
        category.kind
      );
    }
  }

  return { ok: true };
}

/** The user confirms the current (AI-set) category as correct. */
export function approveCategory(
  workspaceId: number,
  transactionId: number,
  decidedAt?: string
): { ok: true } | { ok: false; reason: "not_found" } {
  const ctx = getTransactionContext(workspaceId, transactionId);
  if (!ctx) return { ok: false, reason: "not_found" };

  setTransactionNeedsReview(workspaceId, transactionId, false);
  setCategoryDecidedAt(
    workspaceId,
    transactionId,
    decidedAt ?? new Date().toISOString()
  );
  if (
    ctx.categoryId != null &&
    (ctx.kind === "expense" || ctx.kind === "income")
  ) {
    const category = getAllCategories(workspaceId).find(
      (c) => c.id === ctx.categoryId
    );
    if (
      category &&
      (category.kind === "expense" || category.kind === "income")
    ) {
      recordMerchantCategory(
        workspaceId,
        ctx.description,
        everydayCategoryId(ctx.categoryId, loadTripVersionIndex(workspaceId)),
        category.kind,
        "approved-ai"
      );
    }
  }
  return { ok: true };
}
