export type LedgerRole = "purchase" | "mortgage" | "rent" | "expense";

export interface LedgerRow {
  id: number;
  source: "bank" | "manual";
  date: string;
  amount: number;
  role: LedgerRole;
  description: string | null;
}

export interface LedgerMonth {
  month: string;
  purchase: number;
  mortgage: number;
  rent: number;
  expense: number;
  balance: number;
  cumulative: number;
  rows: LedgerRow[];
}

export interface PropertyLedger {
  totals: { purchase: number; mortgage: number; rent: number; expense: number; balance: number };
  months: LedgerMonth[];
}

const monthOf = (date: string) => date.slice(0, 7);

function nextMonth(key: string): string {
  const year = Number(key.slice(0, 4));
  const month = Number(key.slice(5, 7));
  return month === 12
    ? `${year + 1}-01`
    : `${String(year).padStart(4, "0")}-${String(month + 1).padStart(2, "0")}`;
}

/** Amounts are signed as given and summed without rounding. */
export function buildPropertyLedger(
  rows: LedgerRow[],
  purchaseDate: string | null,
  today: string,
): PropertyLedger {
  const endMonth = monthOf(today);
  let start = endMonth;
  if (purchaseDate && monthOf(purchaseDate) < start) start = monthOf(purchaseDate);
  for (const row of rows) {
    if (monthOf(row.date) < start) start = monthOf(row.date);
  }

  const byMonth = new Map<string, LedgerMonth>();
  const months: LedgerMonth[] = [];
  for (let key = start; key <= endMonth; key = nextMonth(key)) {
    const entry: LedgerMonth = {
      month: key, purchase: 0, mortgage: 0, rent: 0, expense: 0, balance: 0, cumulative: 0, rows: [],
    };
    byMonth.set(key, entry);
    months.push(entry);
  }

  const totals = { purchase: 0, mortgage: 0, rent: 0, expense: 0, balance: 0 };
  for (const row of rows) {
    // Rows dated after today's month have no bucket; keep them in totals via a late month.
    let entry = byMonth.get(monthOf(row.date));
    if (!entry) {
      entry = {
        month: monthOf(row.date), purchase: 0, mortgage: 0, rent: 0, expense: 0, balance: 0, cumulative: 0, rows: [],
      };
      byMonth.set(entry.month, entry);
      months.push(entry);
    }
    entry[row.role] += row.amount;
    entry.balance += row.amount;
    entry.rows.push(row);
    totals[row.role] += row.amount;
    totals.balance += row.amount;
  }

  months.sort((a, b) => (a.month < b.month ? -1 : 1));
  let running = 0;
  for (const m of months) {
    running += m.balance;
    m.cumulative = running;
  }
  return { totals, months };
}
