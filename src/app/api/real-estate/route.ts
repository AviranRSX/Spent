import { NextResponse } from "next/server";
import { createProperty, getProperty, updateProperty } from "@/server/db/queries/properties";
import { getRealEstateHandler } from "@/server/api-handlers/real-estate";
import { buildHandlerContext } from "@/server/lib/handler-context";
import { parsePropertyInput, parsePropertyPatch } from "@/lib/real-estate/validation";
import { getWorkspaceIdFromRequest } from "@/server/lib/workspace-context";

export async function GET(request: Request) {
  const result = getRealEstateHandler(buildHandlerContext(request));
  return NextResponse.json(result.body, { status: result.status });
}

export async function POST(request: Request) {
  const workspaceId = getWorkspaceIdFromRequest(request);
  const body: unknown = await request.json().catch(() => null);
  const parsed = parsePropertyInput(body);
  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.error }, { status: 400 });
  }
  // v1 shows one property per workspace.
  if (getProperty(workspaceId)) {
    return NextResponse.json({ error: "property_exists" }, { status: 409 });
  }
  const property = createProperty(workspaceId, parsed.value);
  return NextResponse.json(property, { status: 201 });
}

export async function PATCH(request: Request) {
  const workspaceId = getWorkspaceIdFromRequest(request);
  const body: unknown = await request.json().catch(() => null);
  const parsed = parsePropertyPatch(body);
  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.error }, { status: 400 });
  }
  const current = getProperty(workspaceId);
  if (!current) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  const property = updateProperty(workspaceId, current.id, parsed.value);
  return NextResponse.json(property);
}
