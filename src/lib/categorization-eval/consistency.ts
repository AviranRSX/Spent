export interface SampledAnswer {
  categoryName: string | null;
  confidence: number | null;
}

export interface AggregatedAnswer {
  categoryName: string | null;
  agreement: number;
  confidence: number;
  statedConfidence: number | null;
}

interface Tally {
  name: string;
  votes: number;
  stated: number[];
}

function mean(values: number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/**
 * Self-consistency over k sampled answers. Invalid (null) answers count in k
 * but never win. Ties go to the higher mean stated confidence (no stated
 * confidence counts as 0), then to the name by code-unit order.
 */
export function aggregateSamples(answers: SampledAnswer[]): AggregatedAnswer {
  const tallies = new Map<string, Tally>();
  for (const answer of answers) {
    if (answer.categoryName === null) continue;
    let tally = tallies.get(answer.categoryName);
    if (!tally) {
      tally = { name: answer.categoryName, votes: 0, stated: [] };
      tallies.set(answer.categoryName, tally);
    }
    tally.votes += 1;
    if (answer.confidence !== null) tally.stated.push(answer.confidence);
  }

  let best: Tally | null = null;
  for (const tally of tallies.values()) {
    if (!best) {
      best = tally;
      continue;
    }
    if (tally.votes !== best.votes) {
      if (tally.votes > best.votes) best = tally;
      continue;
    }
    const tallyMean = mean(tally.stated) ?? 0;
    const bestMean = mean(best.stated) ?? 0;
    if (tallyMean !== bestMean) {
      if (tallyMean > bestMean) best = tally;
      continue;
    }
    if (tally.name < best.name) best = tally;
  }

  if (!best) {
    return { categoryName: null, agreement: 0, confidence: 1, statedConfidence: null };
  }
  const agreement = best.votes / answers.length;
  return {
    categoryName: best.name,
    agreement,
    confidence: Math.max(1, Math.round(7 * agreement)),
    statedConfidence: mean(best.stated),
  };
}
