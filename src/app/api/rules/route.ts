import { NextResponse } from "next/server";
import { isIsoDate } from "@/lib/categorization-rules";
import {
  createRule,
  listRuleViews,
  RuleError,
} from "@/server/db/queries/categorization-rules";
import { toLocalISODate } from "@/server/lib/date-utils";
import { getWorkspaceIdFromRequest } from "@/server/lib/workspace-context";

export async function GET(request: Request) {
  const workspaceId = getWorkspaceIdFromRequest(request);
  return NextResponse.json(listRuleViews(workspaceId, toLocalISODate(new Date())));
}

function positiveId(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

function optionalDate(value: unknown): string | null | undefined {
  if (value === null || value === undefined || value === "") return null;
  return isIsoDate(value) ? value : undefined;
}

const RULE_ERROR_MESSAGES: Record<RuleError["reason"], string> = {
  not_found: "Transaction not found",
  category_not_found: "categoryId is not a category in this workspace",
  cross_kind_not_signed:
    "This category is for the other kind of transaction. Turn on Counts both ways for it first.",
  empty_description: "This transaction has no description to match on",
  invalid_range: "The end date must be on or after the start date",
};

export async function POST(request: Request) {
  const workspaceId = getWorkspaceIdFromRequest(request);
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const transactionId = positiveId(body?.transactionId);
  const categoryId = positiveId(body?.categoryId);
  const validFrom = optionalDate(body?.validFrom);
  const validUntil = optionalDate(body?.validUntil);

  if (!transactionId || !categoryId) {
    return NextResponse.json(
      { error: "transactionId and categoryId are required" },
      { status: 400 }
    );
  }
  if (validFrom === undefined || validUntil === undefined) {
    return NextResponse.json({ error: "Dates must be YYYY-MM-DD" }, { status: 400 });
  }
  if (validFrom && validUntil && validUntil < validFrom) {
    return NextResponse.json({ error: RULE_ERROR_MESSAGES.invalid_range }, { status: 400 });
  }

  try {
    const result = createRule(workspaceId, {
      transactionId,
      categoryId,
      validFrom,
      validUntil,
      applyToPast: body?.applyToPast !== false,
    });
    return NextResponse.json(result, { status: 201 });
  } catch (err) {
    if (err instanceof RuleError) {
      return NextResponse.json(
        { error: RULE_ERROR_MESSAGES[err.reason] },
        { status: err.reason === "not_found" ? 404 : 400 }
      );
    }
    throw err;
  }
}
