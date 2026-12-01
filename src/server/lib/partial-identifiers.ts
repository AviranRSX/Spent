import "server-only";

import type { Database } from "better-sqlite3";

import { computeDedupHash } from "./dedup";

// Leumi lists the current day's movements in a separate section of the export,
// with the reference number missing its leading digits. The same movement in a
// later export carries the full reference, so the identifier part of the dedup
// hash differs and the row would be stored twice. These helpers match such a
// row to the stored one: same account, date, amount and description, where one
// reference ends with the other.
const PARTIAL_IDENTIFIER_PROVIDERS: ReadonlySet<string> = new Set(["leumi_bank_account"]);
const MIN_IDENTIFIER_LENGTH = 4;

interface IdentifiedTransaction {
  accountNumber: string;
  date: string;
  originalAmount: number;
  originalCurrency: string;
  description: string;
  identifier?: string | number | null;
  installmentNumber?: number | null;
  installmentTotal?: number | null;
}

export interface IdentifierUpgrade {
  /** Stored row that carries the shortened reference. */
  id: number;
  identifier: string;
  hash: string;
}

export interface PartialIdentifierPlan<T> {
  /** Incoming rows, with a shortened reference replaced by the stored full one. */
  transactions: T[];
  /** Stored rows whose shortened reference is replaced by the incoming full one. */
  upgrades: IdentifierUpgrade[];
}

function hashOf(txn: IdentifiedTransaction, identifier: string | number | null | undefined): string {
  return computeDedupHash({
    accountNumber: txn.accountNumber,
    date: txn.date,
    originalAmount: txn.originalAmount,
    originalCurrency: txn.originalCurrency,
    description: txn.description,
    identifier,
    installmentNumber: txn.installmentNumber,
    installmentTotal: txn.installmentTotal,
  });
}

export function planPartialIdentifierMatches<T extends IdentifiedTransaction>(
  db: Database,
  workspaceId: number,
  provider: string,
  transactions: T[],
  storedCount: (hash: string) => number
): PartialIdentifierPlan<T> {
  if (!PARTIAL_IDENTIFIER_PROVIDERS.has(provider)) return { transactions, upgrades: [] };

  const incomingHashes = new Set(transactions.map((txn) => hashOf(txn, txn.identifier)));
  const candidates = db.prepare(
    `SELECT id, identifier, dedup_hash AS hash
     FROM transactions
     WHERE workspace_id = ? AND provider = ? AND account_number = ? AND date = ?
       AND original_amount = ? AND description = ?
       AND identifier IS NOT NULL AND identifier <> ? AND length(identifier) >= ?
       AND (? LIKE '%' || identifier OR identifier LIKE '%' || ?)
     ORDER BY id`
  );
  const claimed = new Set<number>();
  const upgrades: IdentifierUpgrade[] = [];

  const resolved = transactions.map((txn) => {
    const identifier = txn.identifier == null ? "" : String(txn.identifier);
    if (identifier.length < MIN_IDENTIFIER_LENGTH) return txn;
    if (storedCount(hashOf(txn, identifier)) > 0) return txn;

    const rows = candidates.all(
      workspaceId,
      provider,
      txn.accountNumber,
      txn.date,
      txn.originalAmount,
      txn.description,
      identifier,
      MIN_IDENTIFIER_LENGTH,
      identifier,
      identifier
    ) as { id: number; identifier: string; hash: string }[];
    // A stored row that another incoming row matches exactly belongs to that row.
    const match = rows.find((row) => !claimed.has(row.id) && !incomingHashes.has(row.hash));
    if (!match) return txn;
    claimed.add(match.id);

    if (match.identifier.length > identifier.length) {
      return { ...txn, identifier: match.identifier };
    }
    upgrades.push({ id: match.id, identifier, hash: hashOf(txn, identifier) });
    return txn;
  });

  return { transactions: resolved, upgrades };
}

/** Gives the planned stored rows the full reference. Returns how many changed. */
export function applyIdentifierUpgrades(
  db: Database,
  workspaceId: number,
  upgrades: IdentifierUpgrade[],
  storedCount: (hash: string) => number
): number {
  const update = db.prepare(
    `UPDATE transactions
     SET identifier = ?, dedup_hash = ?, dedup_sequence = ?, updated_at = datetime('now')
     WHERE workspace_id = ? AND id = ?`
  );
  let changed = 0;
  for (const upgrade of upgrades) {
    changed += update.run(
      upgrade.identifier,
      upgrade.hash,
      storedCount(upgrade.hash),
      workspaceId,
      upgrade.id
    ).changes;
  }
  return changed;
}

/** Stored counts as they will be once the planned upgrades are applied. */
export function adjustCountsForUpgrades(
  counts: Map<string, number>,
  upgrades: IdentifierUpgrade[]
): Map<string, number> {
  const adjusted = new Map(counts);
  for (const upgrade of upgrades) {
    adjusted.set(upgrade.hash, (adjusted.get(upgrade.hash) ?? 0) + 1);
  }
  return adjusted;
}
