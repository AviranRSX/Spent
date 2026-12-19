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
  /** Bank or card, from the gold row. Absent in older rows; read it as `source ?? "bank"`. */
  source?: "bank" | "card";
  /**
   * Sampling weight (1 / inclusion probability) from the gold row: 1 for bank
   * rows. Absent in older rows; read it as `weight ?? 1`.
   */
  weight?: number;
  predicted: string | null;
  /**
   * The prediction scored against goldScored: a trip version maps to its
   * everyday category. Absent in older rows; read it as `predictedScored ?? predicted`.
   */
  predictedScored?: string | null;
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
