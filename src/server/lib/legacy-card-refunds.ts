import "server-only";

import type { Database } from "better-sqlite3";

import { computeDedupHash } from "./dedup";

// Card file imports used to force every amount negative, so refunds were
// stored as spending. Their stored dedup hash is the hash of the negated
// amounts. When the same file is imported again with the fixed parser, these
// helpers find those rows and flip them in place instead of inserting the
// refund a second time.
const LEGACY_SIGN_CARD_PROVIDERS: ReadonlySet<string> = new Set([
  "isracard_bill",
  "cal_bill",
  "max_bill",
]);

interface HashableTransaction {
  accountNumber: string;
  date: string;
  originalAmount: number;
  originalCurrency: string;
  chargedAmount: number;
  description: string;
  identifier?: string | number | null;
  installmentNumber?: number | null;
  installmentTotal?: number | null;
}

export interface LegacyRefundRepair {
  legacyHash: string;
  hash: string;
  /** How many stored rows with `legacyHash` to flip to `hash`. */
  count: number;
  /** Stored rows that already carry `hash`, so new sequences start here. */
  existingHashCount: number;
}

function hashOf(txn: HashableTransaction, originalAmount: number): string {
  return computeDedupHash({
    accountNumber: txn.accountNumber,
    date: txn.date,
    originalAmount,
    originalCurrency: txn.originalCurrency,
    description: txn.description,
    identifier: txn.identifier,
    installmentNumber: txn.installmentNumber,
    installmentTotal: txn.installmentTotal,
  });
}

function isRefund(txn: HashableTransaction): boolean {
  return txn.originalAmount > 0 || txn.chargedAmount > 0;
}

export function planLegacyRefundRepairs(
  provider: string,
  transactions: HashableTransaction[],
  storedCount: (hash: string) => number
): LegacyRefundRepair[] {
  if (!LEGACY_SIGN_CARD_PROVIDERS.has(provider)) return [];

  const batchCounts = new Map<string, number>();
  const refunds = new Map<string, { hash: string; count: number }>();
  for (const txn of transactions) {
    const hash = hashOf(txn, txn.originalAmount);
    batchCounts.set(hash, (batchCounts.get(hash) ?? 0) + 1);
    if (!isRefund(txn)) continue;
    const legacyHash = hashOf(txn, -Math.abs(txn.originalAmount));
    if (legacyHash === hash) continue;
    const entry = refunds.get(legacyHash) ?? { hash, count: 0 };
    entry.count += 1;
    refunds.set(legacyHash, entry);
  }

  const repairs: LegacyRefundRepair[] = [];
  for (const [legacyHash, refund] of refunds) {
    const existingHashCount = storedCount(refund.hash);
    // A real purchase of the same amount on the same day shares the legacy
    // hash. Those stored rows belong to the purchases in this batch.
    const purchasesInBatch = batchCounts.get(legacyHash) ?? 0;
    const spareLegacyRows = storedCount(legacyHash) - purchasesInBatch;
    const stillMissing = refund.count - existingHashCount;
    const count = Math.min(stillMissing, spareLegacyRows);
    if (count > 0) {
      repairs.push({ legacyHash, hash: refund.hash, count, existingHashCount });
    }
  }
  return repairs;
}

/** Flips the planned rows in place. Returns how many rows changed. */
export function applyLegacyRefundRepairs(
  db: Database,
  workspaceId: number,
  repairs: LegacyRefundRepair[]
): number {
  const pick = db.prepare(
    `SELECT id FROM transactions
     WHERE workspace_id = ? AND dedup_hash = ?
     ORDER BY dedup_sequence DESC
     LIMIT ?`
  );
  const flip = db.prepare(
    `UPDATE transactions
     SET original_amount = -original_amount,
         charged_amount = -charged_amount,
         dedup_hash = ?,
         dedup_sequence = ?,
         updated_at = datetime('now')
     WHERE id = ?`
  );
  let changed = 0;
  for (const repair of repairs) {
    const rows = pick.all(workspaceId, repair.legacyHash, repair.count) as {
      id: number;
    }[];
    rows.forEach((row, index) => {
      flip.run(repair.hash, repair.existingHashCount + index, row.id);
      changed += 1;
    });
  }
  return changed;
}

/** Stored counts as they will be once the planned repairs are applied. */
export function adjustCountsForRepairs(
  counts: Map<string, number>,
  repairs: LegacyRefundRepair[]
): Map<string, number> {
  const adjusted = new Map(counts);
  for (const repair of repairs) {
    adjusted.set(repair.legacyHash, (adjusted.get(repair.legacyHash) ?? 0) - repair.count);
    adjusted.set(repair.hash, (adjusted.get(repair.hash) ?? 0) + repair.count);
  }
  return adjusted;
}
