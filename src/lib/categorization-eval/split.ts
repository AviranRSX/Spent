export type SplitHalf = "tune" | "test";

export interface SplitRow {
  id: number;
  gold: string;
  normalizedDescription: string;
  date: string;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// Majority label per description; ties go to the alphabetically first label.
function majorityLabel(rows: SplitRow[]): string {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.gold, (counts.get(row.gold) ?? 0) + 1);
  let best = "";
  let bestCount = -1;
  for (const [label, count] of counts) {
    if (count > bestCount || (count === bestCount && compareStrings(label, best) < 0)) {
      best = label;
      bestCount = count;
    }
  }
  return best;
}

/**
 * Splits the gold set into tune and test halves.
 *
 * Each normalized description is assigned to its majority label. A category
 * with a single assigned description splits that description's rows by date,
 * per gold label: the floor(n/2) earliest rows of each label go to tune and the
 * rest to test, so a one-row label lands in test. Every other category assigns
 * whole descriptions, largest first, to the half holding fewer of that
 * category's own rows so far (ties to tune), so a description never appears in
 * both halves. Only rows whose gold label is the category count for balance.
 */
export function hybridSplit(rows: SplitRow[]): Map<number, SplitHalf> {
  const byDescription = new Map<string, SplitRow[]>();
  for (const row of rows) {
    const group = byDescription.get(row.normalizedDescription);
    if (group) group.push(row);
    else byDescription.set(row.normalizedDescription, [row]);
  }

  const descriptionsByCategory = new Map<string, string[]>();
  for (const [description, group] of byDescription) {
    const category = majorityLabel(group);
    const list = descriptionsByCategory.get(category);
    if (list) list.push(description);
    else descriptionsByCategory.set(category, [description]);
  }

  const split = new Map<number, SplitHalf>();
  for (const [category, descriptions] of descriptionsByCategory) {
    const categoryRows = (description: string) =>
      byDescription.get(description)!.filter((row) => row.gold === category).length;
    if (descriptions.length === 1) {
      // Split per gold label so minority rows that come first cannot take the
      // assigned category's tune share. Dates are ISO YYYY-MM-DD, compared as strings.
      const byLabel = new Map<string, SplitRow[]>();
      for (const row of byDescription.get(descriptions[0])!) {
        const group = byLabel.get(row.gold);
        if (group) group.push(row);
        else byLabel.set(row.gold, [row]);
      }
      for (const labelRows of byLabel.values()) {
        const ordered = [...labelRows].sort(
          (a, b) => compareStrings(a.date, b.date) || a.id - b.id,
        );
        const tuneCount = Math.floor(ordered.length / 2);
        ordered.forEach((row, index) => split.set(row.id, index < tuneCount ? "tune" : "test"));
      }
      continue;
    }

    const ordered = [...descriptions].sort(
      (a, b) =>
        categoryRows(b) - categoryRows(a) || compareStrings(a, b),
    );
    let tuneRows = 0;
    let testRows = 0;
    for (const description of ordered) {
      const half: SplitHalf = testRows < tuneRows ? "test" : "tune";
      if (half === "tune") tuneRows += categoryRows(description);
      else testRows += categoryRows(description);
      for (const row of byDescription.get(description)!) split.set(row.id, half);
    }
  }
  return split;
}
