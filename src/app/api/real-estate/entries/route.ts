import { NextResponse } from "next/server";
import { addPropertyEntry, getProperty } from "@/server/db/queries/properties";
import { parseEntryInput } from "@/lib/real-estate/validation";
import { getWorkspaceIdFromRequest } from "@/server/lib/workspace-context";

export async function POST(request: Request) {
  const workspaceId = getWorkspaceIdFromRequest(request);
  const body: unknown = await request.json().catch(() => null);
  const parsed = parseEntryInput(body);
  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.error }, { status: 400 });
  }
  const property = getProperty(workspaceId);
  const entry = property ? addPropertyEntry(workspaceId, property.id, parsed.value) : null;
  if (!entry) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  return NextResponse.json(entry, { status: 201 });
}
