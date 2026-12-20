export interface RetrievalTarget {
  id: number;
  line: string;
  normalizedDescription: string;
}

export interface RetrievalPoolRow extends RetrievalTarget {
  gold: string;
}

export interface RetrievedExample {
  line: string;
  categoryName: string;
}

const GRAM_SIZE = 3;

// Same normalization as segment comparison in src/server/ai/prompt-render.ts:
// strip LRM / RLM marks, collapse whitespace, trim, lowercase.
function normalizeLine(line: string): string {
  return line.replace(/[\u200e\u200f]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
}

function gramCounts(line: string): Map<string, number> {
  const text = normalizeLine(line);
  const counts = new Map<string, number>();
  if (text.length === 0) return counts;
  if (text.length < GRAM_SIZE) {
    counts.set(text, 1);
    return counts;
  }
  for (let i = 0; i + GRAM_SIZE <= text.length; i++) {
    const gram = text.slice(i, i + GRAM_SIZE);
    counts.set(gram, (counts.get(gram) ?? 0) + 1);
  }
  return counts;
}

function norm(counts: Map<string, number>): number {
  let sum = 0;
  for (const value of counts.values()) sum += value * value;
  return Math.sqrt(sum);
}

function cosine(a: Map<string, number>, aNorm: number, b: Map<string, number>): number {
  const bNorm = norm(b);
  if (aNorm === 0 || bNorm === 0) return 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let dot = 0;
  for (const [gram, value] of small) dot += value * (large.get(gram) ?? 0);
  return dot / (aNorm * bNorm);
}

/**
 * Up to k labeled rows most similar to the target, by cosine similarity of
 * character 3-gram counts. Leave-one-description-out: rows with the target's
 * normalized description, and the target itself, are never returned.
 */
export function retrieveExamples(
  target: RetrievalTarget,
  pool: RetrievalPoolRow[],
  k: number
): RetrievedExample[] {
  if (k <= 0) return [];
  const targetGrams = gramCounts(target.line);
  const targetNorm = norm(targetGrams);
  return pool
    .filter(
      (row) => row.id !== target.id && row.normalizedDescription !== target.normalizedDescription
    )
    .map((row) => ({ row, similarity: cosine(targetGrams, targetNorm, gramCounts(row.line)) }))
    .sort((a, b) => b.similarity - a.similarity || a.row.id - b.row.id)
    .slice(0, k)
    .map(({ row }) => ({ line: row.line, categoryName: row.gold }));
}
