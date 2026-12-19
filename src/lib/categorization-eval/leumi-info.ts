// Matches rows of a Leumi export file to stored Leumi transactions so the
// benchmark can add the file's note text (memo) to the prompt. Stored rows come
// from the same parser, which writes debits as negative and credits as positive
// `chargedAmount`, so signed amounts compare directly.

export type LeumiFileRow = {
  date: string;
  chargedAmount: number;
  identifier?: string;
  memo?: string;
};

export type LeumiStoredRow = {
  id: number;
  date: string;
  chargedAmount: number;
  identifier: string | null;
};

export type LeumiMatchResult = {
  infoById: Map<number, string>;
  matched: number;
  unmatchedStored: number[];
  unmatchedFile: number;
};

function cents(amount: number): number {
  return Math.round(amount * 100);
}

// The newer export can hold the reference as a number cell, which the parser
// turns into a string without leading zeros, while the older HTML export keeps
// them as text. Dropping leading zeros of all-digit references lets both match.
function normalizeIdentifier(identifier: string | null | undefined): string | null {
  const trimmed = identifier?.trim() ?? "";
  if (trimmed === "") return null;
  return /^\d+$/.test(trimmed) ? trimmed.replace(/^0+(?=\d)/, "") : trimmed;
}

// Greedy and order dependent: file rows are taken in input order and each one
// claims a stored row with the same date and amount, preferring an equal
// reference, else the first unused one. Rows with the same date and amount are
// interchangeable for the benchmark except for their note, and the reference
// tie-break covers the cases where they differ.
export function matchLeumiInfo(
  fileRows: LeumiFileRow[],
  stored: LeumiStoredRow[]
): LeumiMatchResult {
  const pools = new Map<string, LeumiStoredRow[]>();
  for (const row of stored) {
    const key = `${row.date}|${cents(row.chargedAmount)}`;
    const pool = pools.get(key);
    if (pool) pool.push(row);
    else pools.set(key, [row]);
  }

  const used = new Set<number>();
  const infoById = new Map<number, string>();
  let matched = 0;
  let unmatchedFile = 0;

  for (const fileRow of fileRows) {
    const candidates = (pools.get(`${fileRow.date}|${cents(fileRow.chargedAmount)}`) ?? []).filter(
      (row) => !used.has(row.id)
    );
    if (candidates.length === 0) {
      unmatchedFile += 1;
      continue;
    }
    const fileId = normalizeIdentifier(fileRow.identifier);
    const choice =
      (fileId != null && candidates.find((row) => normalizeIdentifier(row.identifier) === fileId)) ||
      candidates[0];
    used.add(choice.id);
    matched += 1;
    const memo = fileRow.memo?.trim() ?? "";
    if (memo !== "") infoById.set(choice.id, memo);
  }

  const unmatchedStored = stored.filter((row) => !used.has(row.id)).map((row) => row.id);
  return { infoById, matched, unmatchedStored, unmatchedFile };
}
