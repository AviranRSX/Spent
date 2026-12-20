import "server-only";

import type { PromptVariantOptions } from "./prompts";

/** Integer 1-7. 1 = guessing; 7 = certain. */
export type AIConfidence = number;

export interface CategoryMapping {
  index: number;
  categoryName: string;
  /** True when the AI proposed this as a brand-new category (not in the input list). */
  isNew?: boolean;
  /** How confident the AI is in this categorization (1-7). Missing/invalid → undefined. */
  confidence?: AIConfidence;
}

export interface TransactionForCategorization {
  description: string;
  amount: number;
  currency: string;
  memo?: string | null;
  /** Signed charged amount (negative is money out). Used to render direction. */
  signedAmount?: number;
  /** ISO date (YYYY-MM-DD). */
  date?: string;
  source?: { kind: "bank" | "card"; institution: string };
  /** Extra bank-provided details, rendered only when the variant asks for it. */
  details?: string | null;
}

export interface CategoryForCategorization {
  name: string;
  description: string | null;
  /**
   * When set, this category is a leaf under a parent group. The prompt
   * renders categories grouped by parent name so the model has hierarchy
   * context. The AI is instructed to only return leaf names.
   */
  parentName?: string | null;
}

export interface PastCorrection {
  description: string;
  wrongCategory: string;
  correctCategory: string;
}

export interface MatchingDescriptionHistory {
  normalizedDescription: string;
  displayDescription: string;
  total: number;
  categories: Array<{ categoryName: string; count: number }>;
}

export interface CategorizationPromptObservation {
  systemPrompt: string;
  userPrompt: string;
}

export interface CategorizationOptions {
  allowProposals?: boolean;
  pastCorrections?: PastCorrection[];
  matchingHistory?: MatchingDescriptionHistory[];
  onPrompt?: (observation: CategorizationPromptObservation) => void;
  /** Overrides the provider's sampling defaults. Absent keeps production behaviour. */
  sampling?: { temperature?: number; numCtx?: number; seed?: number };
  /** Prompt variant for experiments. Absent renders the production prompt. */
  variant?: PromptVariantOptions;
  /** Called once per successful request with token counts and HTTP wall time. */
  onUsage?: (usage: CategorizationUsage) => void;
}

export interface CategorizationUsage {
  promptTokens: number | null;
  outputTokens: number | null;
  durationMs: number;
}

export interface AIProvider {
  categorize(
    transactions: TransactionForCategorization[],
    categories: CategoryForCategorization[],
    options?: CategorizationOptions
  ): Promise<CategoryMapping[]>;
}
