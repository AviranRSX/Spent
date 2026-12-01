import type { LedgerRole } from "./ledger";
import type { PropertyDetail, PropertyInput, PropertyPatch } from "./types";

const ROLES: readonly string[] = ["purchase", "mortgage", "rent", "expense"];

function isValidDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  if (m < 1 || m > 12 || d < 1) return false;
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return d <= days;
}

export function parseEntryInput(
  body: unknown,
):
  | { ok: true; value: { date: string; type: LedgerRole; amount: number; description: string | null } }
  | { ok: false; error: string } {
  if (!body || typeof body !== "object") return { ok: false, error: "invalid_body" };
  const { date, type, amount, description } = body as Record<string, unknown>;
  if (!isValidDate(date)) return { ok: false, error: "invalid_date" };
  if (typeof type !== "string" || !ROLES.includes(type)) return { ok: false, error: "invalid_type" };
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount === 0) {
    return { ok: false, error: "invalid_amount" };
  }
  const text = typeof description === "string" ? description.trim() : "";
  return {
    ok: true,
    value: { date, type: type as LedgerRole, amount, description: text === "" ? null : text },
  };
}

type PropertyParse<T> = { ok: true; value: T } | { ok: false; error: string };

function parseName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" || trimmed.length > 200 ? null : trimmed;
}

function parseDetails(value: unknown): PropertyDetail[] | null {
  if (!Array.isArray(value)) return null;
  const out: PropertyDetail[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return null;
    const { label, value: v } = item as Record<string, unknown>;
    if (typeof label !== "string" || typeof v !== "string") return null;
    const l = label.trim();
    if (l === "") return null;
    out.push({ label: l, value: v.trim() });
  }
  return out;
}

export function parsePropertyInput(body: unknown): PropertyParse<PropertyInput> {
  if (!body || typeof body !== "object") return { ok: false, error: "invalid_body" };
  const { name, purchaseDate } = body as Record<string, unknown>;
  const parsedName = parseName(name);
  if (!parsedName) return { ok: false, error: "invalid_name" };
  if (purchaseDate != null && !isValidDate(purchaseDate)) return { ok: false, error: "invalid_date" };
  return { ok: true, value: { name: parsedName, purchaseDate: purchaseDate ?? null } };
}

export function parsePropertyPatch(body: unknown): PropertyParse<PropertyPatch> {
  if (!body || typeof body !== "object") return { ok: false, error: "invalid_body" };
  const raw = body as Record<string, unknown>;
  const patch: PropertyPatch = {};
  if ("name" in raw) {
    const name = parseName(raw.name);
    if (!name) return { ok: false, error: "invalid_name" };
    patch.name = name;
  }
  if ("purchaseDate" in raw) {
    if (raw.purchaseDate !== null && !isValidDate(raw.purchaseDate)) {
      return { ok: false, error: "invalid_date" };
    }
    patch.purchaseDate = raw.purchaseDate;
  }
  if ("details" in raw) {
    const details = parseDetails(raw.details);
    if (!details) return { ok: false, error: "invalid_details" };
    patch.details = details;
  }
  if (Object.keys(patch).length === 0) return { ok: false, error: "empty_patch" };
  return { ok: true, value: patch };
}
