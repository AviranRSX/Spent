import "server-only";

import { getProperty, getPropertyLedgerRows } from "@/server/db/queries/properties";
import { toLocalISODate } from "@/server/lib/date-utils";
import { buildPropertyLedger } from "@/lib/real-estate/ledger";
import type { RealEstateResponse } from "@/lib/real-estate/types";
import { ok, type HandlerContext } from "./types";

export function getRealEstateHandler(ctx: HandlerContext) {
  const property = getProperty(ctx.workspaceId);
  if (!property) return ok<RealEstateResponse>({ property: null, ledger: null });
  const rows = getPropertyLedgerRows(ctx.workspaceId, property.id);
  const ledger = buildPropertyLedger(rows, property.purchaseDate, toLocalISODate(ctx.now));
  return ok<RealEstateResponse>({ property, ledger });
}
