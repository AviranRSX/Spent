export interface ResourceSample {
  at: string;
  vramUsedMb: number | null;
  vramTotalMb: number | null;
  freeRamMb: number;
  offloaded: boolean | null;
}

export interface ResourceLimits {
  vramFraction: number;
  minFreeRamMb: number;
}

export const DEFAULT_LIMITS: ResourceLimits = { vramFraction: 0.95, minFreeRamMb: 8192 };

/** Breach codes in a fixed order: "offload", "vram", "ram". Unknown GPU fields never breach. */
export function breaches(sample: ResourceSample, limits: ResourceLimits): string[] {
  const codes: string[] = [];
  if (sample.offloaded === true) codes.push("offload");
  if (
    sample.vramUsedMb !== null &&
    sample.vramTotalMb !== null &&
    sample.vramTotalMb > 0 &&
    sample.vramUsedMb / sample.vramTotalMb > limits.vramFraction
  ) {
    codes.push("vram");
  }
  if (sample.freeRamMb < limits.minFreeRamMb) codes.push("ram");
  return codes;
}

export interface RunConfig {
  numCtx: number;
  batchSize: number;
  k: number;
}

const MIN_NUM_CTX = 4096;
const PROMPT_HEADROOM_TOKENS = 1024;
const BATCH_STEPS = [50, 25, 10, 5, 1];
const K_STEPS = [20, 10, 5, 3, 0];

function nextLower(steps: number[], current: number): number | null {
  for (const step of steps) {
    if (step < current) return step;
  }
  return null;
}

/**
 * One step down after a resource breach. Halves numCtx first (floored, also
 * when it is not a power of two) while the result stays at least
 * minPromptTokens + 1024 and at least 4096; then moves batchSize, then k, to
 * the next lower value in its list (a value off the list goes to the next
 * lower listed one). Returns null when nothing is left to lower.
 */
export function stepDown(cfg: RunConfig, minPromptTokens: number): RunConfig | null {
  const halfCtx = Math.floor(cfg.numCtx / 2);
  if (halfCtx >= minPromptTokens + PROMPT_HEADROOM_TOKENS && halfCtx >= MIN_NUM_CTX) {
    return { ...cfg, numCtx: halfCtx };
  }
  const batchSize = nextLower(BATCH_STEPS, cfg.batchSize);
  if (batchSize !== null) return { ...cfg, batchSize };
  const k = nextLower(K_STEPS, cfg.k);
  if (k !== null) return { ...cfg, k };
  return null;
}
