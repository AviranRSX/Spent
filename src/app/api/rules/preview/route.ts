import { NextResponse } from "next/server";
import { isIsoDate } from "@/lib/categorization-rules";
import { countRuleMatches } from "@/server/db/queries/categorization-rules";
import { getWorkspaceIdFromRequest } from "@/server/lib/workspace-context";

export async function GET(request: Request) {
  const workspaceId = getWorkspaceIdFromRequest(request);
  const params = new URL(request.url).searchParams;
  const transactionId = Number(params.get("transactionId"));
  const validFrom = params.get("validFrom") || null;
  const validUntil = params.get("validUntil") || null;

  if (!Number.isInteger(transactionId) || transactionId <= 0) {
    return NextResponse.json({ error: "transactionId is required" }, { status: 400 });
  }
  if ((validFrom && !isIsoDate(validFrom)) || (validUntil && !isIsoDate(validUntil))) {
    return NextResponse.json({ error: "Dates must be YYYY-MM-DD" }, { status: 400 });
  }
  if (validFrom && validUntil && validUntil < validFrom) {
    return NextResponse.json(
      { error: "The end date must be on or after the start date" },
      { status: 400 }
    );
  }
  return NextResponse.json({
    matchCount: countRuleMatches(workspaceId, transactionId, validFrom, validUntil),
  });
}
