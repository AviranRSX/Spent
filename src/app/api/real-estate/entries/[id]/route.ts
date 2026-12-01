import { NextResponse } from "next/server";
import { deletePropertyEntry, updatePropertyEntry } from "@/server/db/queries/properties";
import { parseEntryInput } from "@/lib/real-estate/validation";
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
  const entryId = parseId((await params).id);
  if (!entryId) {
    return NextResponse.json({ error: "invalid id" }, { status: 400 });
  }
  const body: unknown = await request.json().catch(() => null);
  const parsed = parseEntryInput(body);
  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.error }, { status: 400 });
  }
  const entry = updatePropertyEntry(workspaceId, entryId, parsed.value);
  if (!entry) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  return NextResponse.json(entry);
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const workspaceId = getWorkspaceIdFromRequest(request);
  const entryId = parseId((await params).id);
  if (!entryId) {
    return NextResponse.json({ error: "invalid id" }, { status: 400 });
  }
  if (!deletePropertyEntry(workspaceId, entryId)) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  return NextResponse.json({ success: true });
}
