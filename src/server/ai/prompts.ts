import "server-only";

import {
  BASELINE_RENDER,
  renderTransactionLine,
  type RenderOptions,
} from "./prompt-render";
import type {
  CategoryForCategorization,
  MatchingDescriptionHistory,
  PastCorrection,
  TransactionForCategorization,
} from "./types";

function renderCategoryLine(c: CategoryForCategorization, indent = ""): string {
  return c.description && c.description.trim().length > 0
    ? `${indent}- ${c.name} - ${c.description.trim()}`
    : `${indent}- ${c.name}`;
}

function renderCategories(categories: CategoryForCategorization[]): string {
  const ungrouped: CategoryForCategorization[] = [];
  const groups = new Map<string, CategoryForCategorization[]>();
  for (const c of categories) {
    const parent = c.parentName?.trim();
    if (parent && parent.length > 0) {
      const list = groups.get(parent) ?? [];
      list.push(c);
      groups.set(parent, list);
    } else {
      ungrouped.push(c);
    }
  }

  if (groups.size === 0) {
    return ungrouped.map((c) => renderCategoryLine(c)).join("\n");
  }

  const sections: string[] = [];
  for (const [parent, kids] of groups) {
    const lines = kids.map((c) => renderCategoryLine(c, "  ")).join("\n");
    sections.push(`${parent}:\n${lines}`);
  }
  if (ungrouped.length > 0) {
    const lines = ungrouped.map((c) => renderCategoryLine(c, "  ")).join("\n");
    sections.push(`Ungrouped:\n${lines}`);
  }
  return sections.join("\n");
}

const HIERARCHY_RULE =
  "Category lists may show group headers (e.g., 'Food:') with leaves indented beneath them. Group headers are NOT valid categoryName values - always pick a leaf (the indented name).";
export const TRAVEL_SPENDING_RULE =
  "Spending abroad is categorized by what it is (Restaurants, Groceries, Transport, Shopping). Use Hotels for any lodging (hotels, hostels, zimmers, Airbnb, Booking.com), in Israel or abroad. Use Activities for tours, attractions and excursions on a trip. Use Travel only for car rentals and travel agencies.";

function renderCorrections(corrections: PastCorrection[]): string {
  if (corrections.length === 0) return "";
  const lines = corrections
    .map(
      (c) =>
        `- "${c.description}" → wrong: ${c.wrongCategory}, correct: ${c.correctCategory}`
    )
    .join("\n");
  return `
Past corrections (the AI miscategorized these before - apply the lesson to similar merchants):
${lines}
`;
}

function renderMatchingHistory(
  matchingHistory: MatchingDescriptionHistory[]
): string {
  const uniqueHistory = new Map<string, MatchingDescriptionHistory>();
  for (const history of matchingHistory) {
    if (!uniqueHistory.has(history.normalizedDescription)) {
      uniqueHistory.set(history.normalizedDescription, history);
    }
  }
  if (uniqueHistory.size === 0) return "";

  const lines = Array.from(uniqueHistory.values())
    .map((history) => {
      const counts = history.categories
        .map((category) => `${category.categoryName}: ${category.count}`)
        .join(", ");
      return `- "${history.displayDescription}": ${counts}. Total: ${history.total}.`;
    })
    .join("\n");
  return `
Matching description history:
${lines}
`;
}

const BASELINE_CONFIDENCE_BLOCK = `Confidence scale (integer 1-7):
- 7: certain. Well-known merchant, clearly fits this category.
- 5-6: confident. Reasonable inference, minor ambiguity.
- 4: moderate. The category fits but other categories are plausible.
- 1-3: uncertain. Description is generic, merchant is unknown, or several categories could fit. Be honest - when in doubt give 1-3.`;

const ANCHORED_CONFIDENCE_BLOCK = `Confidence scale (integer 1-7):
- 7: certain. Well-known merchant, clearly fits this category.
- 5-6: confident. Reasonable inference, minor ambiguity.
- 4: moderate. The category fits but other categories are plausible.
- 1-3: uncertain. Description is generic, merchant is unknown, or several categories could fit. Be honest - when in doubt give 1-3.
- A generic description with no details: at most 3.`;

export interface PromptVariantOptions {
  render: RenderOptions;
  confidenceRubric?: "baseline" | "anchored";
  examplesByIndex?: Map<number, Array<{ line: string; categoryName: string }>>;
}

export function buildCategorizationPrompt(
  transactions: TransactionForCategorization[],
  categories: CategoryForCategorization[],
  allowProposals = false,
  pastCorrections: PastCorrection[] = [],
  matchingHistory: MatchingDescriptionHistory[] = [],
  variant: PromptVariantOptions = { render: BASELINE_RENDER }
): string {
  const CONFIDENCE_BLOCK =
    variant.confidenceRubric === "anchored"
      ? ANCHORED_CONFIDENCE_BLOCK
      : BASELINE_CONFIDENCE_BLOCK;
  const categoriesBlock = renderCategories(categories);
  const correctionsBlock = renderCorrections(pastCorrections);
  const matchingHistoryBlock = renderMatchingHistory(matchingHistory);

  const transactionLines = transactions
    .map((t, i) => {
      const line = renderTransactionLine(t, i, variant.render);
      const examples = variant.examplesByIndex?.get(i);
      if (!examples || examples.length === 0) return line;
      const rendered = examples
        .map((e) => `"${e.line}" → ${e.categoryName}`)
        .join("\n");
      return `${line}\nExamples:\n${rendered}`;
    })
    .join("\n");

  if (!allowProposals) {
    return `Categorize these financial transactions.

Categories (use ONLY these names):
${categoriesBlock}
${correctionsBlock}
${matchingHistoryBlock}
Transactions:
${transactionLines}

Return ONLY a valid JSON array. Each element MUST have "index" (number), "categoryName" (string from the list above), and "confidence" (integer 1-7).
Example: [{"index": 0, "categoryName": "Groceries", "confidence": 7}, {"index": 1, "categoryName": "Transport", "confidence": 5}]

${CONFIDENCE_BLOCK}

Rules:
- Use ONLY category names from the provided list.
- ${HIERARCHY_RULE}
- ${TRAVEL_SPENDING_RULE}
- Every transaction must be categorized; pick the closest matching category.
- Israeli merchant names (Hebrew or transliterated) are common; categorize based on the business type.
- Pay attention to the "NOT" clauses in the category descriptions - they disambiguate common confusions.
- Apply lessons from "Past corrections" - if a new merchant resembles a past correction, prefer the corrected category.
- Matching-description history contains prior categorized transactions with the same normalized description.
- Treat this history as strong evidence, but resolve ambiguity using the transaction details and category definitions.`;
  }

  // Proposal mode: the AI is encouraged to suggest new categories whenever
  // a transaction doesn't have a clear fit in the existing list.
  return `Categorize these financial transactions. Use an existing category when one clearly fits. When no existing category is a good fit, propose a new one.

Existing categories:
${categoriesBlock}
${correctionsBlock}
${matchingHistoryBlock}
Transactions:
${transactionLines}

Return ONLY a valid JSON array. Each element MUST have "index" (number), "categoryName" (string), and "confidence" (integer 1-7). If you propose a new category, add "isNew": true.

Existing category example: {"index": 0, "categoryName": "Groceries", "confidence": 7}
New category example:      {"index": 3, "categoryName": "Pet Supplies", "isNew": true, "confidence": 5}

${CONFIDENCE_BLOCK}

Rules for new categories:
- General English names that describe a TYPE of spending, not a specific merchant. Good: "Pet Supplies", "Childcare", "Tools & Hardware", "Books & Media". Bad: "Petco", "My favorite cafe".
- Title Case, 1-3 words, ASCII letters and spaces only.
- If several transactions need the same new category, reuse the same name with isNew: true on each.
- Don't over-propose. If an existing category is a reasonable fit, prefer it.

Rules for every transaction:
- Every transaction must be categorized - either an existing or a proposed new category.
- ${HIERARCHY_RULE}
- ${TRAVEL_SPENDING_RULE}
- Israeli merchant names (Hebrew or transliterated) are common; categorize based on the business type.
- Pay attention to the "NOT" clauses in the category descriptions.
- Apply lessons from "Past corrections" - if a new merchant resembles a past correction, prefer the corrected category.
- Matching-description history contains prior categorized transactions with the same normalized description.
- Treat this history as strong evidence, but resolve ambiguity using the transaction details and category definitions.`;
}

export const SYSTEM_PROMPT =
  "You are a financial transaction categorizer. You receive transaction descriptions and return JSON categorizations. Be precise and consistent. Respond with ONLY the JSON array, no other text.";
