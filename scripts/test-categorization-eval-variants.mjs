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

const { retrieveExamples } = await import("../src/lib/categorization-eval/retrieval.ts");
const { aggregateSamples } = await import("../src/lib/categorization-eval/consistency.ts");
const { VARIANTS, combineVariants } = await import("../src/server/ai/prompt-variants.ts");

const RENDER_KEYS = [
  "dedupeSegments",
  "includeDetails",
  "includeDirection",
  "includeSource",
  "includeDayOfMonth",
];

function row(id, line, normalizedDescription, gold = "Cat") {
  return { id, line, normalizedDescription, gold };
}

test("retrieval excludes same description", () => {
  const target = { id: 1, line: "הוראת קבע", normalizedDescription: "desc-a" };
  const pool = [
    row(1, "הוראת קבע", "desc-a", "Self"),
    row(2, "הוראת קבע", "desc-a", "Rent"),
    row(3, "הוראת קבע 2", "desc-a", "Rent"),
  ];
  assert.deepEqual(retrieveExamples(target, pool, 5), []);
});

test("retrieval excludes the target id even with another description", () => {
  const target = { id: 7, line: "abc", normalizedDescription: "x" };
  const pool = [row(7, "abc", "y", "A"), row(8, "abd", "z", "B")];
  assert.deepEqual(retrieveExamples(target, pool, 5), [{ line: "abd", categoryName: "B" }]);
});

test("retrieval ranks by similarity", () => {
  const target = { id: 100, line: "הוראת קבע", normalizedDescription: "target" };
  const pool = [
    row(1, "הוראת קבע לדוגמה", "d1", "Rent"),
    row(2, "משכורת", "d2", "Salary"),
    row(3, "הוראת קבע אחרת", "d3", "Loans"),
  ];
  const result = retrieveExamples(target, pool, 1);
  assert.equal(result.length, 1);
  assert.ok(["הוראת קבע לדוגמה", "הוראת קבע אחרת"].includes(result[0].line));
  const all = retrieveExamples(target, pool, 3);
  assert.equal(all[2].line, "משכורת");
});

test("retrieval breaks similarity ties by lower id", () => {
  const target = { id: 100, line: "abcdef", normalizedDescription: "t" };
  const pool = [row(9, "abcdef", "d9", "Late"), row(4, "abcdef", "d4", "Early")];
  assert.deepEqual(retrieveExamples(target, pool, 1), [{ line: "abcdef", categoryName: "Early" }]);
});

test("retrieval handles k <= 0, k above the pool, and short lines", () => {
  const target = { id: 100, line: "ab", normalizedDescription: "t" };
  const pool = [row(1, "ab", "d1", "A"), row(2, "zz", "d2", "B")];
  assert.deepEqual(retrieveExamples(target, pool, 0), []);
  assert.deepEqual(retrieveExamples(target, pool, -2), []);
  const all = retrieveExamples(target, pool, 10);
  assert.deepEqual(all, [
    { line: "ab", categoryName: "A" },
    { line: "zz", categoryName: "B" },
  ]);
});

test("consistency", () => {
  const result = aggregateSamples([
    { categoryName: "A", confidence: 6 },
    { categoryName: "A", confidence: 4 },
    { categoryName: "B", confidence: 7 },
    { categoryName: "A", confidence: null },
    { categoryName: null, confidence: null },
  ]);
  assert.equal(result.categoryName, "A");
  assert.ok(Math.abs(result.agreement - 0.6) < 1e-9);
  assert.equal(result.confidence, 4);
  assert.ok(Math.abs(result.statedConfidence - 5) < 1e-9);
});

test("consistency breaks ties by stated confidence then name", () => {
  const byConfidence = aggregateSamples([
    { categoryName: "A", confidence: 3 },
    { categoryName: "B", confidence: 6 },
    { categoryName: "A", confidence: 3 },
    { categoryName: "B", confidence: null },
  ]);
  assert.equal(byConfidence.categoryName, "B");
  assert.equal(byConfidence.statedConfidence, 6);

  const byName = aggregateSamples([
    { categoryName: "b", confidence: 5 },
    { categoryName: "B", confidence: 5 },
  ]);
  assert.equal(byName.categoryName, "B");
  assert.equal(byName.agreement, 0.5);
  assert.equal(byName.confidence, 4);
});

test("consistency with no usable answers", () => {
  for (const answers of [[], [{ categoryName: null, confidence: 5 }]]) {
    assert.deepEqual(aggregateSamples(answers), {
      categoryName: null,
      agreement: 0,
      confidence: 1,
      statedConfidence: null,
    });
  }
  const low = aggregateSamples([
    { categoryName: "A", confidence: null },
    { categoryName: null, confidence: null },
    { categoryName: null, confidence: null },
    { categoryName: null, confidence: null },
    { categoryName: null, confidence: null },
    { categoryName: null, confidence: null },
    { categoryName: null, confidence: null },
    { categoryName: null, confidence: null },
    { categoryName: null, confidence: null },
    { categoryName: null, confidence: null },
  ]);
  assert.equal(low.categoryName, "A");
  assert.equal(low.confidence, 1);
  assert.equal(low.statedConfidence, null);
});

test("registry", () => {
  const v0 = VARIANTS.V0;
  for (const key of RENDER_KEYS) assert.equal(v0.render[key], false, key);
  assert.equal(v0.examples, null);
  assert.equal(v0.samples, null);
  assert.equal(v0.crossKindSigned, false);
  assert.equal(v0.categoryDescriptionOverrides, null);
  assert.equal(v0.confidenceRubric, "baseline");
  assert.equal(v0.requiresConventions, false);

  assert.equal(VARIANTS.V1.render.dedupeSegments, true);
  assert.equal(VARIANTS.V1.render.includeDetails, true);
  assert.equal(VARIANTS.V1.render.includeDirection, false);
  assert.equal(VARIANTS.V2.render.includeDirection, true);
  assert.equal(VARIANTS.V2.render.includeSource, true);
  assert.equal(VARIANTS.V2.render.dedupeSegments, false);
  assert.equal(VARIANTS.V3.render.includeDayOfMonth, true);
  assert.deepEqual(VARIANTS.V5.examples, { k: 5 });
  assert.deepEqual(VARIANTS.V6.samples, { k: 5, temperature: 0.7 });
  assert.equal(VARIANTS.V7.confidenceRubric, "anchored");
  assert.equal(VARIANTS.V8.crossKindSigned, true);

  for (const id of ["V1", "V2", "V3", "V5", "V6", "V7", "V8"]) {
    assert.equal(VARIANTS[id].requiresConventions, false, id);
    assert.equal(VARIANTS[id].id, id);
  }

  const combined = combineVariants(["V1", "V2"]);
  assert.equal(combined.id, "V1+V2");
  for (const key of ["dedupeSegments", "includeDetails", "includeDirection", "includeSource"]) {
    assert.equal(combined.render[key], true, key);
  }
  assert.equal(combined.render.includeDayOfMonth, false);
});

test("V4 needs the conventions file", () => {
  assert.equal(VARIANTS.V4.requiresConventions, true);
  assert.equal(VARIANTS.V4.categoryDescriptionOverrides, null);
  for (const key of RENDER_KEYS) assert.equal(VARIANTS.V4.render[key], false, key);
});

test("combineVariants unions switches and later ids win on numbers", () => {
  const c = combineVariants(["V4", "V5", "V6", "V7", "V8"]);
  assert.equal(c.requiresConventions, true);
  assert.deepEqual(c.examples, { k: 5 });
  assert.deepEqual(c.samples, { k: 5, temperature: 0.7 });
  assert.equal(c.confidenceRubric, "anchored");
  assert.equal(c.crossKindSigned, true);
  assert.equal(combineVariants(["V7", "V0"]).confidenceRubric, "anchored");
  assert.throws(() => combineVariants(["V1", "V99"]), /V99/);
});

test("registry cannot be mutated through results", () => {
  const combined = combineVariants(["V5"]);
  combined.examples.k = 99;
  combined.render.includeDetails = true;
  assert.equal(VARIANTS.V5.examples.k, 5);
  assert.equal(VARIANTS.V5.render.includeDetails, false);
  assert.throws(() => {
    VARIANTS.V0.render.dedupeSegments = true;
  });
  assert.equal(VARIANTS.V0.render.dedupeSegments, false);
});
