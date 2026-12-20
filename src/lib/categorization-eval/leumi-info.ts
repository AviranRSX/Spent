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
// A very large numeric reference may come out in exponent form (for example
// "1.2e+21"); it is not all digits and compares as-is after trim.
function normalizeIdentifier(identifier: string | null | undefined): string | null {
  const trimmed = identifier?.trim() ?? "";
  if (trimmed === "") return null;
  return /^\d+$/.test(trimmed) ? trimmed.replace(/^0+(?=\d)/, "") : trimmed;
}

// Two passes, one-to-one. Pass 1: every file row with a reference claims an
// unused stored row with the same date, amount and reference. Pass 2: each
// remaining file row, in input order, takes the first unused stored row with
// the same date and amount, in stored order. Reference matches go first so a
// row without one cannot take the stored row another row's reference names.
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
  const candidatesFor = (fileRow: LeumiFileRow) =>
    pools.get(`${fileRow.date}|${cents(fileRow.chargedAmount)}`) ?? [];

  const used = new Set<number>();
  const choices: Array<LeumiStoredRow | undefined> = fileRows.map(() => undefined);

  fileRows.forEach((fileRow, index) => {
    const fileId = normalizeIdentifier(fileRow.identifier);
    if (fileId == null) return;
    const choice = candidatesFor(fileRow).find(
      (row) => !used.has(row.id) && normalizeIdentifier(row.identifier) === fileId
    );
    if (choice) {
      used.add(choice.id);
      choices[index] = choice;
    }
  });

  fileRows.forEach((fileRow, index) => {
    if (choices[index]) return;
    const choice = candidatesFor(fileRow).find((row) => !used.has(row.id));
    if (choice) {
      used.add(choice.id);
      choices[index] = choice;
    }
  });

  const infoById = new Map<number, string>();
  let matched = 0;
  let unmatchedFile = 0;
  fileRows.forEach((fileRow, index) => {
    const choice = choices[index];
    if (!choice) {
      unmatchedFile += 1;
      return;
    }
    matched += 1;
    const memo = fileRow.memo?.trim() ?? "";
    if (memo !== "") infoById.set(choice.id, memo);
  });

  const unmatchedStored = stored.filter((row) => !used.has(row.id)).map((row) => row.id);
  return { infoById, matched, unmatchedStored, unmatchedFile };
}
