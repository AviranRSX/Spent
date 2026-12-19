import assert from "node:assert/strict";
import test from "node:test";

import { checkConventions } from "./eval/check-conventions.mjs";

test("checkConventions reports missing and unknown categories", () => {
  const result = checkConventions({ Groceries: "Supermarkets only.", Pets: "Vet and food." }, ["Groceries", "Restaurants"]);
  assert.deepEqual(result, { missing: ["Restaurants"], unknown: ["Pets"] });
});

test("checkConventions passes with full coverage", () => {
  const result = checkConventions({ Groceries: "a", Restaurants: "b" }, ["Restaurants", "Groceries", "Groceries"]);
  assert.deepEqual(result, { missing: [], unknown: [] });
});

test("an empty or non-string convention counts as missing", () => {
  const result = checkConventions({ Groceries: "  ", Restaurants: 3 }, ["Groceries", "Restaurants"]);
  assert.deepEqual(result, { missing: ["Groceries", "Restaurants"], unknown: [] });
});
