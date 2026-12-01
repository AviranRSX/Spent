import { NextResponse } from "next/server";
import { isIsoDate } from "@/lib/categorization-rules";
import {
  deleteRule,
  dismissRuleEnd,
  extendRule,
} from "@/server/db/queries/categorization-rules";
import { getWorkspaceIdFromRequest } from "@/server/lib/workspace-context";

function parseId(id: string): number | null {
  const n = Number(id);
  return Number.isInteger(n) && n > 0 ? n : null;
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const workspaceId = getWorkspaceIdFromRequest(request);
  const ruleId = parseId((await params).id);
  if (!ruleId) {
    return NextResponse.json({ error: "Invalid rule id" }, { status: 400 });
  }
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;

  if (body?.endDismissed === true) {
    if (!dismissRuleEnd(workspaceId, ruleId)) {
      return NextResponse.json({ error: "not found" }, { status: 404 });
    }
    return NextResponse.json({ success: true });
  }

  if (!isIsoDate(body?.validUntil)) {
    return NextResponse.json(
      { error: "Send validUntil as YYYY-MM-DD, or endDismissed: true" },
      { status: 400 }
    );
  }
  // extendRule also refuses an end before the rule's start, so a miss is
  // either an unknown id or a bad range.
  if (!extendRule(workspaceId, ruleId, body.validUntil)) {
    return NextResponse.json(
      { error: "Rule not found, or the end date is before its start date" },
      { status: 400 }
    );
  }
  return NextResponse.json({ success: true });
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const workspaceId = getWorkspaceIdFromRequest(request);
  const ruleId = parseId((await params).id);
  if (!ruleId) {
    return NextResponse.json({ error: "Invalid rule id" }, { status: 400 });
  }
  if (!deleteRule(workspaceId, ruleId)) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  return NextResponse.json({ success: true });
}
