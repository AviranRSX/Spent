export interface RowResult {
  rowId: number;
  variant: string;
  repeat: number;
  seed: number;
  half: "tune" | "test";
  provider: string;
  naturalKind: "expense" | "income";
  categorySource: "ai" | "user";
  normalizedDescription: string;
  group: string;
  gold: string;
  predicted: string | null;
  confidence: number;
  agreement: number | null;
  statedConfidence: number | null;
  correct: boolean;
  invalid: boolean;
  error: string | null;
  batchIndex: number;
  truncated: boolean;
  resourceLimited: boolean;
  promptTokens: number | null;
  /** Answer tokens per batch; absent in rows written before it was recorded. */
  outputTokens?: number | null;
  durationMs: number;
}
