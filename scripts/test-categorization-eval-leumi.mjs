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

const { matchLeumiInfo } = await import("../src/lib/categorization-eval/leumi-info.ts");

// Synthetic rows only. Debits are negative, as the Leumi parser emits them.

test("matches by date and amount", () => {
  const result = matchLeumiInfo(
    [{ date: "2026-03-04", chargedAmount: -120.5, identifier: "9001", memo: "synthetic note" }],
    [{ id: 7, date: "2026-03-04", chargedAmount: -120.5, identifier: null }]
  );
  assert.equal(result.infoById.get(7), "synthetic note");
  assert.equal(result.matched, 1);
  assert.deepEqual(result.unmatchedStored, []);
  assert.equal(result.unmatchedFile, 0);
});

test("reference breaks ties", () => {
  const result = matchLeumiInfo(
    [{ date: "2026-03-04", chargedAmount: -50, identifier: "222", memo: "second" }],
    [
      { id: 1, date: "2026-03-04", chargedAmount: -50, identifier: "111" },
      { id: 2, date: "2026-03-04", chargedAmount: -50, identifier: "222" },
    ]
  );
  assert.equal(result.infoById.get(2), "second");
  assert.equal(result.infoById.has(1), false);
  assert.deepEqual(result.unmatchedStored, [1]);
});

test("one-to-one", () => {
  const result = matchLeumiInfo(
    [{ date: "2026-05-01", chargedAmount: 300, memo: "only one" }],
    [
      { id: 10, date: "2026-05-01", chargedAmount: 300, identifier: null },
      { id: 11, date: "2026-05-01", chargedAmount: 300, identifier: null },
    ]
  );
  assert.equal(result.matched, 1);
  assert.deepEqual(result.unmatchedStored, [11]);
  assert.equal(result.infoById.get(10), "only one");
});

test("no memo means no entry", () => {
  const result = matchLeumiInfo(
    [
      { date: "2026-06-02", chargedAmount: -10 },
      { date: "2026-06-03", chargedAmount: -20, memo: "   " },
    ],
    [
      { id: 3, date: "2026-06-02", chargedAmount: -10, identifier: null },
      { id: 4, date: "2026-06-03", chargedAmount: -20, identifier: null },
    ]
  );
  assert.equal(result.matched, 2);
  assert.equal(result.infoById.size, 0);
});

test("amounts compare to the cent and signs must match", () => {
  const result = matchLeumiInfo(
    [
      { date: "2026-07-01", chargedAmount: -0.1 - 0.2, memo: "float sum" },
      { date: "2026-07-02", chargedAmount: 40, memo: "credit" },
    ],
    [
      { id: 5, date: "2026-07-01", chargedAmount: -0.3, identifier: null },
      { id: 6, date: "2026-07-02", chargedAmount: -40, identifier: null },
    ]
  );
  assert.equal(result.infoById.get(5), "float sum");
  assert.equal(result.matched, 1);
  assert.deepEqual(result.unmatchedStored, [6]);
  assert.equal(result.unmatchedFile, 1);
});

test("different date does not match and counts the file row as unmatched", () => {
  const result = matchLeumiInfo(
    [{ date: "2026-08-01", chargedAmount: -15, memo: "x" }],
    [{ id: 8, date: "2026-08-02", chargedAmount: -15, identifier: null }]
  );
  assert.equal(result.matched, 0);
  assert.equal(result.unmatchedFile, 1);
  assert.deepEqual(result.unmatchedStored, [8]);
});

test("identifiers are trimmed and compared without leading zeros", () => {
  const result = matchLeumiInfo(
    [{ date: "2026-09-01", chargedAmount: -70, identifier: " 4567 ", memo: "zeros" }],
    [
      { id: 20, date: "2026-09-01", chargedAmount: -70, identifier: "1234" },
      { id: 21, date: "2026-09-01", chargedAmount: -70, identifier: "0004567" },
    ]
  );
  assert.equal(result.infoById.get(21), "zeros");
  assert.deepEqual(result.unmatchedStored, [20]);
});

test("memo is trimmed", () => {
  const result = matchLeumiInfo(
    [{ date: "2026-10-01", chargedAmount: -1, memo: "  padded  " }],
    [{ id: 30, date: "2026-10-01", chargedAmount: -1, identifier: null }]
  );
  assert.equal(result.infoById.get(30), "padded");
});

test("a row without a reference does not take a row another reference matches", () => {
  const result = matchLeumiInfo(
    [
      { date: "2026-11-01", chargedAmount: -25, memo: "no ref" },
      { date: "2026-11-01", chargedAmount: -25, identifier: "111", memo: "ref 111" },
    ],
    [
      { id: 1, date: "2026-11-01", chargedAmount: -25, identifier: "111" },
      { id: 2, date: "2026-11-01", chargedAmount: -25, identifier: "222" },
    ]
  );
  assert.deepEqual([...result.infoById].sort((a, b) => a[0] - b[0]), [
    [1, "ref 111"],
    [2, "no ref"],
  ]);
  assert.equal(result.matched, 2);
  assert.deepEqual(result.unmatchedStored, []);
  assert.equal(result.unmatchedFile, 0);
});

test("a non-matching reference placed first falls back after exact references", () => {
  const result = matchLeumiInfo(
    [
      { date: "2026-11-02", chargedAmount: -35, identifier: "999", memo: "unknown ref" },
      { date: "2026-11-02", chargedAmount: -35, identifier: "111", memo: "ref 111" },
    ],
    [
      { id: 1, date: "2026-11-02", chargedAmount: -35, identifier: "111" },
      { id: 2, date: "2026-11-02", chargedAmount: -35, identifier: "222" },
    ]
  );
  assert.deepEqual([...result.infoById].sort((a, b) => a[0] - b[0]), [
    [1, "ref 111"],
    [2, "unknown ref"],
  ]);
  assert.equal(result.matched, 2);
  assert.equal(result.unmatchedFile, 0);
});
