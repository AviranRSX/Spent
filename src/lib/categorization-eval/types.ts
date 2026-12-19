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
  /** The stored gold label, as in the database (may be a trip version). */
  gold: string;
  /**
   * The label scored against: a trip version maps to its everyday category.
   * Absent in rows written before it was recorded; read it as `goldScored ?? gold`.
   */
  goldScored?: string;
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
