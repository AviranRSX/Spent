import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) {
      const target = path.join(process.cwd(), "src", specifier.slice(2));
      const withExt = path.extname(target) === "" ? `${target}.ts` : target;
      return nextResolve(pathToFileURL(withExt).href, context);
    }
    return nextResolve(specifier, context);
  },
});

const { kindForCategory, pickerCategories } = await import("../src/lib/category-kind.ts");

const cat = (id, name, kind, signed = false) => ({
  id, parentId: null, name, color: "#000", icon: null, kind,
  budgetMode: "tracking", description: null, signed,
});

describe("kind follows category", () => {
  test("kindForCategory", () => {
    assert.equal(kindForCategory("expense", "income"), "income");
    assert.equal(kindForCategory("income", "expense"), "expense");
    assert.equal(kindForCategory("transfer", "income"), "transfer");
    assert.equal(kindForCategory("expense", "expense"), "expense");
  });

  test("pickerCategories offers only signed categories of the other kind", () => {
    const groceries = cat(1, "Groceries", "expense");
    const salary = cat(2, "Salary", "income");
    const rent = cat(3, "Rent", "income", true);
    const res = pickerCategories("expense", [groceries], [salary, rent]);
    assert.deepEqual(res.same, [groceries]);
    assert.deepEqual(res.crossKind, [rent]);
    assert.equal(res.moveBack, false);
  });

  test("pickerCategories leaves parent categories out of the cross-kind list", () => {
    const parent = { ...cat(10, "Housing", "income", true) };
    const child = { ...cat(11, "Rent", "income", true), parentId: 10 };
    const res = pickerCategories("expense", [], [parent, child]);
    assert.deepEqual(res.crossKind, [child]);
  });

  test("pickerCategories offers the natural kind's leaves to move a flipped row back", () => {
    const salary = cat(2, "Salary", "income");
    const rent = cat(3, "Rent", "income", true);
    const parent = cat(4, "Other income", "income");
    const gifts = { ...cat(5, "Gifts", "income"), parentId: 4 };
    // An income row filed under a signed expense category is now an expense.
    const res = pickerCategories("expense", [], [salary, rent, parent, gifts], "income");
    assert.equal(res.moveBack, true);
    assert.deepEqual(res.crossKind, [salary, rent, gifts]);
  });

  test("pickerCategories ignores a natural kind that matches the row or is a transfer", () => {
    const salary = cat(2, "Salary", "income");
    const rent = cat(3, "Rent", "income", true);
    for (const natural of ["expense", "transfer", null, undefined]) {
      const res = pickerCategories("expense", [], [salary, rent], natural);
      assert.equal(res.moveBack, false);
      assert.deepEqual(res.crossKind, [rent]);
    }
  });
});

const { amountKey, ruleMatches, isRuleEndingSoon } = await import(
  "../src/lib/categorization-rules.ts"
);

const rule = (over = {}) => ({
  id: 1,
  merchantKey: "mobile check deposit",
  amount: 6000,
  categoryId: 3,
  validFrom: null,
  validUntil: null,
  endDismissed: false,
  createdAt: "2026-01-01 00:00:00",
  ...over,
});

describe("categorization rules", () => {
  test("amountKey rounds to agorot", () => {
    assert.equal(amountKey(5999.999999), amountKey(6000));
    assert.notEqual(amountKey(6000.01), amountKey(6000));
    assert.equal(amountKey(-0.001), "0.00");
    assert.equal(amountKey(-500), "-500.00");
  });

  test("ruleMatches checks key, amount and inclusive date range", () => {
    const r = rule({ validFrom: "2026-02-01", validUntil: "2028-03-31" });
    const row = { merchantKey: "mobile check deposit", chargedAmount: 6000, date: "2026-05-10" };
    assert.equal(ruleMatches(r, row), true);
    assert.equal(ruleMatches(r, { ...row, date: "2026-02-01" }), true);
    assert.equal(ruleMatches(r, { ...row, date: "2028-03-31" }), true);
    assert.equal(ruleMatches(r, { ...row, date: "2026-01-31" }), false);
    assert.equal(ruleMatches(r, { ...row, date: "2028-04-01" }), false);
    assert.equal(ruleMatches(r, { ...row, chargedAmount: 6100 }), false);
    assert.equal(ruleMatches(r, { ...row, chargedAmount: -6000 }), false);
    assert.equal(ruleMatches(r, { ...row, merchantKey: "standing order" }), false);
    assert.equal(ruleMatches(rule(), { ...row, date: "1999-01-01" }), true);
  });

  test("isRuleEndingSoon from 30 days before the end, until dismissed", () => {
    const r = rule({ validUntil: "2028-03-31" });
    assert.equal(isRuleEndingSoon(r, "2028-02-29"), false);
    assert.equal(isRuleEndingSoon(r, "2028-03-01"), true);
    assert.equal(isRuleEndingSoon(r, "2028-04-15"), true);
    assert.equal(isRuleEndingSoon({ ...r, endDismissed: true }, "2028-03-15"), false);
    assert.equal(isRuleEndingSoon(rule(), "2028-03-15"), false);
  });
});

const { buildPropertyLedger } = await import("../src/lib/real-estate/ledger.ts");
const { parseEntryInput } = await import("../src/lib/real-estate/validation.ts");

const lrow = (id, date, amount, role, source = "bank") => ({
  id, source, date, amount, role, description: null,
});

describe("property ledger", () => {
  test("sums signed rent in one month", () => {
    const l = buildPropertyLedger(
      [lrow(1, "2026-03-05", 6000, "rent"), lrow(2, "2026-03-20", -500, "rent")],
      "2026-03-01",
      "2026-03-31",
    );
    assert.equal(l.months.length, 1);
    assert.equal(l.months[0].rent, 5500);
    assert.equal(l.totals.rent, 5500);
  });

  test("empty months appear with zeros", () => {
    const l = buildPropertyLedger([lrow(1, "2026-01-10", -7000, "mortgage")], null, "2026-03-15");
    assert.deepEqual(l.months.map((m) => m.month), ["2026-01", "2026-02", "2026-03"]);
    assert.equal(l.months[1].balance, 0);
    assert.equal(l.months[2].cumulative, -7000);
  });

  test("a row before the purchase date extends the range", () => {
    const l = buildPropertyLedger([lrow(1, "2025-11-30", -1200, "expense")], "2026-01-15", "2026-01-20");
    assert.equal(l.months[0].month, "2025-11");
    assert.equal(l.months.length, 3);
    assert.equal(l.totals.expense, -1200);
  });

  test("cumulative includes purchase entries", () => {
    const l = buildPropertyLedger(
      [lrow(1, "2026-01-02", -100000, "purchase", "manual"), lrow(2, "2026-02-05", 6000, "rent")],
      "2026-01-02",
      "2026-02-28",
    );
    assert.equal(l.months[0].purchase, -100000);
    assert.equal(l.months[1].cumulative, -94000);
    assert.equal(l.totals.balance, -94000);
  });
});

describe("parseEntryInput", () => {
  const ok = { date: "2026-03-01", type: "rent", amount: 6000, description: " x " };
  test("accepts valid input", () => {
    const r = parseEntryInput(ok);
    assert.equal(r.ok, true);
    assert.equal(r.value.description, "x");
  });
  test("rejects bad input", () => {
    assert.equal(parseEntryInput({ ...ok, amount: 0 }).ok, false);
    assert.equal(parseEntryInput({ ...ok, type: "other" }).ok, false);
    assert.equal(parseEntryInput({ ...ok, date: "2026-13-01" }).ok, false);
    assert.equal(parseEntryInput({ ...ok, date: "2026-02-30" }).ok, false);
    assert.equal(parseEntryInput(null).ok, false);
  });
});

describe("money direction", async () => {
  const { isMoneyIn } = await import("@/lib/money-direction");

  test("a negative row in a signed income category reads as money out", () => {
    assert.equal(isMoneyIn({ kind: "income", chargedAmount: -250 }), false);
  });

  test("positive income and card refunds read as money in", () => {
    assert.equal(isMoneyIn({ kind: "income", chargedAmount: 3000 }), true);
    assert.equal(isMoneyIn({ kind: "expense", chargedAmount: 40 }), true);
  });

  test("purchases read as money out", () => {
    assert.equal(isMoneyIn({ kind: "expense", chargedAmount: -40 }), false);
  });
});
