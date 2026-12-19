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

const { hybridSplit } = await import("../src/lib/categorization-eval/split.ts");

let nextId = 1;
function rowsFor(gold, normalizedDescription, count, startMonth = 1) {
  const rows = [];
  for (let i = 0; i < count; i += 1) {
    const month = String(startMonth + i).padStart(2, "0");
    rows.push({ id: nextId++, gold, normalizedDescription, date: `2026-${month}-10` });
  }
  return rows;
}

function halvesOf(split, rows) {
  const tune = rows.filter((row) => split.get(row.id) === "tune");
  const test = rows.filter((row) => split.get(row.id) === "test");
  return { tune, test };
}

test("multi-description category splits by description", () => {
  const rows = [
    ...rowsFor("A", "shop d1", 4),
    ...rowsFor("A", "shop d2", 3),
    ...rowsFor("A", "shop d3", 2),
    ...rowsFor("A", "shop d4", 1),
  ];
  const split = hybridSplit(rows);
  assert.equal(split.size, rows.length);
  for (const description of ["shop d1", "shop d2", "shop d3", "shop d4"]) {
    const halves = new Set(
      rows.filter((row) => row.normalizedDescription === description).map((row) => split.get(row.id)),
    );
    assert.equal(halves.size, 1, `${description} must land in one half`);
  }
  const { tune, test: testRows } = halvesOf(split, rows);
  assert.equal(tune.length, 5);
  assert.equal(testRows.length, 5);
  // d1 (4) tune, d2 (3) test, d3 (2) test, d4 (1) tune.
  assert.equal(split.get(rows[0].id), "tune");
  assert.equal(split.get(rows[4].id), "test");
  assert.equal(split.get(rows[7].id), "test");
  assert.equal(split.get(rows[9].id), "tune");
});

test("single-description category splits by date", () => {
  // Inserted out of date order so the split cannot rely on input order.
  const ordered = rowsFor("M", "mortgage payment", 5);
  const rows = [ordered[3], ordered[0], ordered[4], ordered[2], ordered[1]];
  const split = hybridSplit(rows);
  assert.deepEqual(
    ordered.map((row) => split.get(row.id)),
    ["tune", "tune", "test", "test", "test"],
  );
});

test("single-description date ties are broken by row id", () => {
  const rows = [
    { id: 30, gold: "M", normalizedDescription: "cheque", date: "2026-03-01" },
    { id: 10, gold: "M", normalizedDescription: "cheque", date: "2026-03-01" },
    { id: 20, gold: "M", normalizedDescription: "cheque", date: "2026-03-01" },
    { id: 40, gold: "M", normalizedDescription: "cheque", date: "2026-03-01" },
  ];
  const split = hybridSplit(rows);
  assert.equal(split.get(10), "tune");
  assert.equal(split.get(20), "tune");
  assert.equal(split.get(30), "test");
  assert.equal(split.get(40), "test");
});

test("majority label decides a mixed description", () => {
  const mixed = [
    ...rowsFor("A", "corner store", 3),
    ...rowsFor("B", "corner store", 1, 4),
  ];
  const rows = [
    ...rowsFor("A", "big market", 5),
    ...mixed,
    ...rowsFor("B", "pharmacy", 2),
    ...rowsFor("B", "clinic", 2),
  ];
  const split = hybridSplit(rows);
  const halves = new Set(mixed.map((row) => split.get(row.id)));
  assert.equal(halves.size, 1);
  // Assigned to A: big market (5) goes to tune, so corner store goes to test.
  // Had it been assigned to B (as its own row count of 4 would put it first), it would go to tune.
  assert.equal(split.get(mixed[0].id), "test");
});

test("one-row category goes to test per floor(n/2) to tune", () => {
  const rows = rowsFor("Solo", "one off", 1);
  const split = hybridSplit(rows);
  assert.equal(split.get(rows[0].id), "test");
});

test("deterministic", () => {
  const rows = [
    ...rowsFor("A", "shop d1", 4),
    ...rowsFor("A", "shop d2", 4),
    ...rowsFor("A", "shop d3", 2),
    ...rowsFor("M", "mortgage payment", 5),
    ...rowsFor("B", "corner store", 3),
    ...rowsFor("C", "corner store", 3),
  ];
  const first = hybridSplit(rows);
  const second = hybridSplit([...rows].reverse());
  assert.deepEqual([...first.entries()].sort((a, b) => a[0] - b[0]), [...second.entries()].sort((a, b) => a[0] - b[0]));
  assert.deepEqual(hybridSplit(rows), first);
});

test("every category with 2+ rows is in both halves", () => {
  const rows = [
    ...rowsFor("A", "shop d1", 4),
    ...rowsFor("A", "shop d2", 1),
    ...rowsFor("M", "mortgage payment", 2),
    ...rowsFor("K", "kiosk", 1),
    ...rowsFor("K", "kiosk two", 1),
    ...rowsFor("Big", "x1", 7),
    ...rowsFor("Big", "x2", 6),
    ...rowsFor("Big", "x3", 6),
    ...rowsFor("Big", "x4", 1),
  ];
  const split = hybridSplit(rows);
  for (const category of ["A", "M", "K", "Big"]) {
    const { tune, test: testRows } = halvesOf(split, rows.filter((row) => row.gold === category));
    assert.ok(tune.length > 0, `${category} has tune rows`);
    assert.ok(testRows.length > 0, `${category} has test rows`);
  }
});

test("single-description date split is per label when minority rows come first", () => {
  const rows = [
    { id: 101, gold: "B", normalizedDescription: "x", date: "2026-01-10" },
    { id: 102, gold: "B", normalizedDescription: "x", date: "2026-02-10" },
    { id: 103, gold: "A", normalizedDescription: "x", date: "2026-03-10" },
    { id: 104, gold: "A", normalizedDescription: "x", date: "2026-04-10" },
    { id: 105, gold: "A", normalizedDescription: "x", date: "2026-05-10" },
  ];
  const split = hybridSplit(rows);
  assert.deepEqual(
    rows.map((row) => split.get(row.id)),
    ["tune", "test", "tune", "test", "test"],
  );
});

test("single-description date split keeps a lone early minority row in test", () => {
  const rows = [
    { id: 201, gold: "B", normalizedDescription: "y", date: "2026-01-10" },
    { id: 202, gold: "A", normalizedDescription: "y", date: "2026-02-10" },
    { id: 203, gold: "A", normalizedDescription: "y", date: "2026-03-10" },
  ];
  const split = hybridSplit(rows);
  assert.deepEqual(rows.map((row) => split.get(row.id)), ["test", "tune", "test"]);
});

test("greedy balance counts only rows of the category itself", () => {
  // A: d1 has 3 A rows plus 2 B minority rows; d2 has 4 A rows; d3 has 2 A rows.
  // Counting only A rows: d2 (4) tune, d1 (3 A) test, d3 (2): test 3 < tune 4 -> test.
  // Counting all rows (d1 = 5): d1 tune, d2 test, d3: test 4 < tune 5 -> test; d1 would be tune.
  const rows = [
    { id: 301, gold: "A", normalizedDescription: "d1", date: "2026-01-01" },
    { id: 302, gold: "A", normalizedDescription: "d1", date: "2026-01-02" },
    { id: 303, gold: "A", normalizedDescription: "d1", date: "2026-01-03" },
    { id: 304, gold: "B", normalizedDescription: "d1", date: "2026-01-04" },
    { id: 305, gold: "B", normalizedDescription: "d1", date: "2026-01-05" },
    ...rowsFor("A", "d2", 4),
    ...rowsFor("A", "d3", 2),
  ];
  const split = hybridSplit(rows);
  assert.equal(split.get(301), "test");
  assert.equal(split.get(rows[5].id), "tune");
});
