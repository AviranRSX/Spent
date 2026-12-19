import assert from "node:assert/strict";
import path from "node:path";
import { registerHooks } from "node:module";
import test from "node:test";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier.startsWith(".") &&
      path.extname(specifier) === "" &&
      context.parentURL?.includes("/src/")
    ) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
});

const render = await import("../src/server/ai/prompt-render.ts");
const prompts = await import("../src/server/ai/prompts.ts");

const { BASELINE_RENDER, dedupeSegments, renderTransactionLine } = render;

// Captured from the production template before the renderer was introduced.
const BASELINE_SNAPSHOT = "Categorize these financial transactions.\n\nCategories (use ONLY these names):\n- Groceries - Food shops\n- Transport\n\n\nTransactions:\n0: \"תיאור\" | ILS 400.00 | memo: \"פרט\"\n1: \"Shop B\" | ILS 25.50\n\nReturn ONLY a valid JSON array. Each element MUST have \"index\" (number), \"categoryName\" (string from the list above), and \"confidence\" (integer 1-7).\nExample: [{\"index\": 0, \"categoryName\": \"Groceries\", \"confidence\": 7}, {\"index\": 1, \"categoryName\": \"Transport\", \"confidence\": 5}]\n\nConfidence scale (integer 1-7):\n- 7: certain. Well-known merchant, clearly fits this category.\n- 5-6: confident. Reasonable inference, minor ambiguity.\n- 4: moderate. The category fits but other categories are plausible.\n- 1-3: uncertain. Description is generic, merchant is unknown, or several categories could fit. Be honest - when in doubt give 1-3.\n\nRules:\n- Use ONLY category names from the provided list.\n- Category lists may show group headers (e.g., 'Food:') with leaves indented beneath them. Group headers are NOT valid categoryName values - always pick a leaf (the indented name).\n- Spending abroad is categorized by what it is (Restaurants, Groceries, Transport, Shopping). Use Hotels for any lodging (hotels, hostels, zimmers, Airbnb, Booking.com), in Israel or abroad. Use Activities for tours, attractions and excursions on a trip. Use Travel only for car rentals and travel agencies.\n- Every transaction must be categorized; pick the closest matching category.\n- Israeli merchant names (Hebrew or transliterated) are common; categorize based on the business type.\n- Pay attention to the \"NOT\" clauses in the category descriptions - they disambiguate common confusions.\n- Apply lessons from \"Past corrections\" - if a new merchant resembles a past correction, prefer the corrected category.\n- Matching-description history contains prior categorized transactions with the same normalized description.\n- Treat this history as strong evidence, but resolve ambiguity using the transaction details and category definitions.";

const FULL = {
  dedupeSegments: true,
  includeDetails: true,
  includeDirection: true,
  includeSource: true,
  includeDayOfMonth: true,
};

test("baseline line is byte-identical to today", () => {
  assert.equal(
    renderTransactionLine(
      { description: "תיאור", amount: -400, currency: "ILS", memo: "פרט" },
      0,
      BASELINE_RENDER
    ),
    '0: "תיאור" | ILS 400.00 | memo: "פרט"'
  );
  assert.equal(
    renderTransactionLine(
      { description: "תיאור", amount: -400, currency: "ILS" },
      3,
      BASELINE_RENDER
    ),
    '3: "תיאור" | ILS 400.00'
  );
});

test("default variant prompt equals the pre-change snapshot", () => {
  const txns = [
    { description: "תיאור", amount: -400, currency: "ILS", memo: "פרט" },
    { description: "Shop B", amount: 25.5, currency: "ILS" },
  ];
  const cats = [
    { name: "Groceries", description: "Food shops" },
    { name: "Transport", description: null },
  ];
  assert.equal(prompts.buildCategorizationPrompt(txns, cats), BASELINE_SNAPSHOT);
});

const REPEATED =
  "פעולה · לטובת: חברת דוגמה בעמ עבור: חשבון 123 · חברת דוגמה בעמ · חשבון 123";
const MEMO = "לטובת: חברת דוגמה בעמ עבור: חשבון 123";

test("dedupeSegments drops repeated payee", () => {
  assert.deepEqual(dedupeSegments(REPEATED, MEMO), {
    description: "פעולה · לטובת: חברת דוגמה בעמ עבור: חשבון 123",
    memo: null,
  });
});

test("dedupeSegments ignores RTL marks and spacing", () => {
  const noisy =
    "פעולה · לטובת: חברת דוגמה בעמ עבור: חשבון 123 · חברת\u200f  דוגמה בעמ · חשבון  123\u200e";
  const noisyMemo = "לטובת:  חברת דוגמה\u200f בעמ עבור: חשבון 123";
  assert.deepEqual(dedupeSegments(noisy, noisyMemo), {
    description: "פעולה · לטובת: חברת דוגמה בעמ עבור: חשבון 123",
    memo: null,
  });
});

test("dedupeSegments keeps distinct segments", () => {
  assert.deepEqual(dedupeSegments("א · ב", "ג"), { description: "א · ב", memo: "ג" });
});

test("full render", () => {
  assert.equal(
    renderTransactionLine(
      {
        description: "הוראת קבע",
        signedAmount: -400,
        amount: -400,
        currency: "ILS",
        date: "2026-03-01",
        source: { kind: "bank", institution: "Leumi" },
        details: "העברה ל: דוגמה",
      },
      0,
      FULL
    ),
    '0: "הוראת קבע" | -400.00 ILS (out) | bank: Leumi | day 1 | details: "העברה ל: דוגמה"'
  );
});

test("missing optional fields render nothing", () => {
  const line = renderTransactionLine(
    { description: "x", amount: 10, currency: "ILS" },
    1,
    FULL
  );
  assert.equal(line, '1: "x" | 10.00 ILS (in)');
  assert.ok(!line.includes("undefined"));
});

test("memo and distinct details render side by side", () => {
  assert.equal(
    renderTransactionLine(
      { description: "א", amount: -5, currency: "ILS", memo: "ב", details: "ג" },
      0,
      { ...BASELINE_RENDER, includeDetails: true }
    ),
    '0: "א" | ILS 5.00 | memo: "ב" | details: "ג"'
  );
});

test("details equal to the memo renders once", () => {
  assert.equal(
    renderTransactionLine(
      { description: "א", amount: -5, currency: "ILS", memo: "ב ב", details: "ב\u200f  ב" },
      0,
      { ...BASELINE_RENDER, includeDetails: true }
    ),
    '0: "א" | ILS 5.00 | memo: "ב ב"'
  );
});

test("zero amount has no direction suffix and details-off keeps memo", () => {
  assert.equal(
    renderTransactionLine(
      { description: "x", amount: 0, currency: "ILS", memo: "m" },
      0,
      { ...BASELINE_RENDER, includeDirection: true }
    ),
    '0: "x" | 0.00 ILS | memo: "m"'
  );
});

test("examples render under the transaction line", () => {
  const out = prompts.buildCategorizationPrompt(
    [{ description: "Shop B", amount: -5, currency: "ILS" }],
    [{ name: "Groceries", description: null }],
    false,
    [],
    [],
    {
      render: BASELINE_RENDER,
      examplesByIndex: new Map([
        [0, [{ line: "Shop A | ILS 3.00", categoryName: "Groceries" }]],
      ]),
    }
  );
  assert.ok(
    out.includes('0: "Shop B" | ILS 5.00\nExamples:\n"Shop A | ILS 3.00" → Groceries\n')
  );
});

test("anchored rubric", () => {
  const out = prompts.buildCategorizationPrompt(
    [{ description: "a", amount: -1, currency: "ILS" }],
    [{ name: "Groceries", description: null }],
    false,
    [],
    [],
    { render: BASELINE_RENDER, confidenceRubric: "anchored" }
  );
  assert.ok(out.includes("- A generic description with no details: at most 3."));
});

test("V2 renders a card refund as refund", () => {
  const card = { kind: "card", institution: "Max" };
  const v2 = { ...BASELINE_RENDER, includeDirection: true, includeSource: true };
  const refund = renderTransactionLine(
    { description: "Synthetic Shop", amount: 35, signedAmount: 35, currency: "ILS", source: card },
    0,
    v2
  );
  assert.equal(refund, '0: "Synthetic Shop" | 35.00 ILS (refund) | card: Max');
  assert.ok(!refund.includes("(in)"));
  // The spec renders card rows with the absolute amount.
  assert.equal(
    renderTransactionLine(
      { description: "Synthetic Shop", amount: -120, signedAmount: -120, currency: "ILS", source: card },
      1,
      v2
    ),
    '1: "Synthetic Shop" | 120.00 ILS (purchase) | card: Max'
  );
  // Bank rows keep v1's signed amount with in and out.
  const bank = { kind: "bank", institution: "Leumi" };
  assert.equal(
    renderTransactionLine({ description: "x", amount: 35, currency: "ILS", source: bank }, 0, v2),
    '0: "x" | 35.00 ILS (in) | bank: Leumi'
  );
  assert.equal(
    renderTransactionLine({ description: "x", amount: -35, currency: "ILS", source: bank }, 0, v2),
    '0: "x" | -35.00 ILS (out) | bank: Leumi'
  );
  // Without direction a card row renders as the baseline does.
  assert.equal(
    renderTransactionLine({ description: "x", amount: 35, currency: "ILS", source: card }, 0, BASELINE_RENDER),
    '0: "x" | ILS 35.00'
  );
});
