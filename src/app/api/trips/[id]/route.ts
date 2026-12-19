import { NextResponse } from "next/server";
import {
  deleteTrip,
  getTrip,
  updateTrip,
} from "@/server/db/queries/trips";
import { getTripDetailHandler } from "@/server/api-handlers/trips";
import { runTripWrite } from "@/server/trips/remap";
import { buildHandlerContext } from "@/server/lib/handler-context";
import { parseTripId, parseTripPatch } from "@/lib/trips/validation";
import { getWorkspaceIdFromRequest } from "@/server/lib/workspace-context";

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Context) {
  const { id } = await params;
  const result = getTripDetailHandler(buildHandlerContext(request, { id }));
  return NextResponse.json(result.body, { status: result.status });
}

export async function PATCH(request: Request, { params }: Context) {
  const workspaceId = getWorkspaceIdFromRequest(request);
  const id = parseTripId((await params).id);
  if (id == null) return NextResponse.json({ error: "invalid id" }, { status: 400 });
  const current = getTrip(workspaceId, id);
  if (!current) return NextResponse.json({ error: "not found" }, { status: 404 });
  const body: unknown = await request.json().catch(() => null);
  const parsed = parseTripPatch(body, current);
  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.error }, { status: 400 });
  }
  const trip = runTripWrite(workspaceId, () => updateTrip(workspaceId, id, parsed.value), {
    tripId: () => id,
    changed: (updated) => updated !== null,
  });
  return NextResponse.json(trip);
}

export async function DELETE(request: Request, { params }: Context) {
  const workspaceId = getWorkspaceIdFromRequest(request);
  const id = parseTripId((await params).id);
  if (id == null) return NextResponse.json({ error: "invalid id" }, { status: 400 });
  const deleted = runTripWrite(workspaceId, () => deleteTrip(workspaceId, id), {
    tripId: () => id,
    changed: (ok) => ok,
  });
  if (!deleted) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  return NextResponse.json({ success: true });
}
