import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import Database from "better-sqlite3";

const srcRoot = path.join(process.cwd(), "src");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) {
      const target = path.join(srcRoot, specifier.slice(2));
      const withExt = path.extname(target) === "" ? `${target}.ts` : target;
      return nextResolve(pathToFileURL(withExt).href, context);
    }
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

const tmpRoot = path.join(process.cwd(), ".tmp-tests");
mkdirSync(tmpRoot, { recursive: true });
const dataDir = mkdtempSync(path.join(tmpRoot, "spent-real-estate-"));
process.env.SPENT_DATA_DIR = dataDir;

test.after(() => {
  globalThis._db?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const { getDb } = await import("../src/server/db/index.ts");

test("migration 029 adds real estate tables and categories.signed", () => {
  const db = getDb();
  const signed = db.prepare("PRAGMA table_info(categories)").all().find((c) => c.name === "signed");
  assert.ok(signed, "categories.signed exists");
  assert.equal(String(signed.dflt_value), "0");
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map((r) => r.name);
  for (const name of ["properties", "property_categories", "property_entries", "categorization_rules"]) {
    assert.ok(tables.includes(name), `${name} exists`);
  }

  const wsId = db.prepare("SELECT id FROM workspaces ORDER BY id LIMIT 1").get().id;
  const catId = db.prepare("SELECT id FROM categories WHERE workspace_id = ? LIMIT 1").get(wsId).id;
  const insert = db.prepare(
    `INSERT INTO categorization_rules (workspace_id, merchant_key, amount, category_id, valid_from, valid_until)
     VALUES (?, ?, ?, ?, ?, ?)`
  );
  insert.run(wsId, "check deposit", 6000, catId, null, null);
  assert.throws(() => insert.run(wsId, "check deposit", 6000, catId, null, null));
  assert.throws(() => insert.run(wsId, "other deposit", 6000, catId, "2027-01-01", "2026-01-01"));
});

test("signed category: a row's kind follows its category", async () => {
  const db = getDb();
  const { applyCategoryDecision } = await import("../src/server/lib/category-decisions.ts");
  const { getCashFlow } = await import("../src/server/db/queries/home.ts");
  const { updateCategorySigned, getCategoryByName } = await import("../src/server/db/queries/categories.ts");

  const wsId = db.prepare("INSERT INTO workspaces (name, slug) VALUES ('Signed', 'signed')").run().lastInsertRowid;
  const mkCat = (name, kind) =>
    db.prepare("INSERT INTO categories (workspace_id, name, color, kind) VALUES (?, ?, '#123456', ?)")
      .run(wsId, name, kind).lastInsertRowid;
  const groceries = mkCat("Groceries", "expense");
  const rent = mkCat("Rent", "income");
  assert.equal(updateCategorySigned(wsId, rent, true), "ok");
  assert.equal(getCategoryByName(wsId, "Rent").signed, true);
  assert.equal(getCategoryByName(wsId, "Groceries").signed, false);

  const runId = db
    .prepare(
      "INSERT INTO sync_runs (workspace_id, provider, started_at, status, scrape_from_date) VALUES (?, 'max', '2026-03-01', 'completed', '2026-03-01')"
    )
    .run(wsId).lastInsertRowid;
  let n = 0;
  const mkTxn = (kind, desc) => {
    n += 1;
    return db.prepare(
      `INSERT INTO transactions (workspace_id, account_number, provider, date, processed_date, description,
         original_amount, charged_amount, original_currency, type, status, kind, category_id, sync_run_id, dedup_hash)
       VALUES (?, '0000', 'max', '2026-03-10', '2026-03-10', ?, -500, -500, 'ILS', 'normal', 'completed', ?, ?, ?, ?)`
    ).run(wsId, desc, kind, groceries, runId, `real-estate-signed-${n}`).lastInsertRowid;
  };
  const kindOf = (id) => db.prepare("SELECT kind, charged_amount AS amt FROM transactions WHERE id = ?").get(id);
  const flow = () => getCashFlow(wsId, "2026-03-01", "2026-03-31");

  const id = mkTxn("expense", "synthetic tenant deposit");
  const before = flow();
  assert.deepEqual(applyCategoryDecision(wsId, id, rent, { learn: true }), { ok: true });
  assert.deepEqual(kindOf(id), { kind: "income", amt: -500 });
  const mid = flow();
  assert.equal(mid.income, before.income - 500);
  assert.equal(mid.expenses, before.expenses - 500);
  assert.equal(mid.income - mid.expenses, before.income - before.expenses);

  applyCategoryDecision(wsId, id, groceries, { learn: true });
  assert.equal(kindOf(id).kind, "expense");
  assert.deepEqual(flow(), before);

  const tid = mkTxn("transfer", "synthetic transfer row");
  applyCategoryDecision(wsId, tid, rent, { learn: true });
  assert.equal(kindOf(tid).kind, "transfer");

  const lid = mkTxn("expense", "synthetic nolearn merchant");
  applyCategoryDecision(wsId, lid, rent, { learn: false });
  const memoryFor = (desc) =>
    db
      .prepare("SELECT COUNT(*) AS c FROM merchant_categories WHERE workspace_id = ? AND merchant_key LIKE ?")
      .get(wsId, "%" + desc + "%").c;
  assert.equal(memoryFor("nolearn"), 0);
  const l2 = mkTxn("expense", "synthetic learn merchant");
  applyCategoryDecision(wsId, l2, rent, { learn: true });
  assert.equal(memoryFor("learn merchant"), 1);

});

test("cross-kind decisions need a signed category; auto budget input ignores row kind", async () => {
  const db = getDb();
  const { applyCategoryDecision } = await import("../src/server/lib/category-decisions.ts");
  const budgets = await import("../src/server/db/queries/budgets.ts");

  const wsId = db.prepare("INSERT INTO workspaces (name, slug) VALUES ('Guard', 'guard')").run().lastInsertRowid;
  const mkCat = (name, kind) =>
    db.prepare("INSERT INTO categories (workspace_id, name, color, kind) VALUES (?, ?, '#123456', ?)")
      .run(wsId, name, kind).lastInsertRowid;
  const groceries = mkCat("Groceries", "expense");
  const salary = mkCat("Salary", "income");
  const rent = mkCat("Rent", "income");
  db.prepare("UPDATE categories SET signed = 1 WHERE id = ?").run(rent);
  const runId = db
    .prepare(
      "INSERT INTO sync_runs (workspace_id, provider, started_at, status, scrape_from_date) VALUES (?, 'max', '2026-03-01', 'completed', '2026-03-01')"
    )
    .run(wsId).lastInsertRowid;
  let n = 0;
  const mkTxn = (kind, desc, amount = -500) => {
    n += 1;
    return db.prepare(
      `INSERT INTO transactions (workspace_id, account_number, provider, date, processed_date, description,
         original_amount, charged_amount, original_currency, type, status, kind, category_id, sync_run_id, dedup_hash)
       VALUES (?, '0000', 'max', '2026-03-10', '2026-03-10', ?, ?, ?, 'ILS', 'normal', 'completed', ?, ?, ?, ?)`
    ).run(wsId, desc, amount, amount, kind, groceries, runId, `real-estate-guard-${n}`).lastInsertRowid;
  };
  const row = (id) => db.prepare("SELECT kind, category_id AS cat FROM transactions WHERE id = ?").get(id);

  const id = mkTxn("expense", "synthetic guard row");
  assert.deepEqual(applyCategoryDecision(wsId, id, salary, { learn: true }), {
    ok: false,
    reason: "cross_kind_not_signed",
  });
  assert.deepEqual(row(id), { kind: "expense", cat: groceries });

  assert.deepEqual(applyCategoryDecision(wsId, id, rent, { learn: true }), { ok: true });
  assert.equal(row(id).kind, "income");
  assert.deepEqual(applyCategoryDecision(wsId, id, groceries, { learn: true }), { ok: true });
  assert.deepEqual(row(id), { kind: "expense", cat: groceries });

  // A negative transfer row in an expense category still counts as positive spend.
  const prev = new Date();
  prev.setDate(1);
  prev.setMonth(prev.getMonth() - 1);
  const prevDate = `${prev.getFullYear()}-${String(prev.getMonth() + 1).padStart(2, "0")}-10`;
  db.prepare(
    `INSERT INTO transactions (workspace_id, account_number, provider, date, processed_date, description,
       original_amount, charged_amount, original_currency, type, status, kind, category_id, sync_run_id, dedup_hash)
     VALUES (?, '0000', 'max', ?, ?, 'synthetic outgoing transfer', -700, -700, 'ILS', 'normal', 'completed', 'transfer', ?, ?, 'real-estate-guard-transfer')`
  ).run(wsId, prevDate, prevDate, groceries, runId);
  const auto = budgets.getAutoBudgetAverage(wsId, 1).find((r) => r.categoryId === groceries);
  assert.ok(auto, "transfer spend in an expense category is kept");
  assert.equal(auto.amount, 700);
});

async function ruleFixture(name) {
  const db = getDb();
  const wsId = db
    .prepare("INSERT INTO workspaces (name, slug) VALUES (?, ?)")
    .run(name, name.toLowerCase()).lastInsertRowid;
  const mkCat = (catName, kind, signed = 0) =>
    db
      .prepare("INSERT INTO categories (workspace_id, name, color, kind, signed) VALUES (?, ?, '#123456', ?, ?)")
      .run(wsId, catName, kind, signed).lastInsertRowid;
  const runId = db
    .prepare(
      "INSERT INTO sync_runs (workspace_id, provider, started_at, status, scrape_from_date) VALUES (?, 'hapoalim', '2026-03-01', 'completed', '2026-03-01')"
    )
    .run(wsId).lastInsertRowid;
  let n = 0;
  const mkTxn = (kind, desc, amount, date = "2026-03-10", categoryId = null) => {
    n += 1;
    return db
      .prepare(
        `INSERT INTO transactions (workspace_id, account_number, provider, date, processed_date, description,
           original_amount, charged_amount, original_currency, type, status, kind, category_id, sync_run_id, dedup_hash)
         VALUES (?, '0000', 'hapoalim', ?, ?, ?, ?, ?, 'ILS', 'normal', 'completed', ?, ?, ?, ?)`
      )
      .run(wsId, date, date, desc, amount, amount, kind, categoryId, runId, `${name}-${n}`).lastInsertRowid;
  };
  const row = (id) =>
    db
      .prepare(
        "SELECT kind, category_id AS cat, category_source AS source, needs_review AS review FROM transactions WHERE id = ?"
      )
      .get(id);
  const memoryCount = () =>
    db.prepare("SELECT COUNT(*) AS c FROM merchant_categories WHERE workspace_id = ?").get(wsId).c;
  return { db, wsId, mkCat, mkTxn, row, memoryCount };
}

test("rule step runs before merchant memory and flips kind into signed categories", async () => {
  const { normalizeMerchant, recordMerchantCategory } = await import("../src/server/lib/merchant-memory.ts");
  const { categorizeWorkspaceTransactions } = await import("../src/server/sync/categorization.ts");
  const { db, wsId, mkCat, mkTxn, row, memoryCount } = await ruleFixture("RulePipe");
  const rent = mkCat("Rent", "income", 1);
  const investment = mkCat("Investment Income", "income");
  const salary = mkCat("Salary", "income");
  mkCat("Groceries", "expense");
  const insertRule = db.prepare(
    "INSERT INTO categorization_rules (workspace_id, merchant_key, amount, category_id) VALUES (?, ?, ?, ?)"
  );

  // (a) the rule beats memory only at the exact amount
  insertRule.run(wsId, normalizeMerchant("mobile check deposit"), 6000, rent);
  recordMerchantCategory(wsId, "mobile check deposit", investment, "income", "user");
  const hit = mkTxn("income", "mobile check deposit", 6000);
  const miss = mkTxn("income", "mobile check deposit", 6100);

  // (b) a rule into a signed income category from an expense row
  insertRule.run(wsId, normalizeMerchant("standing order"), -500, rent);
  const standing = mkTxn("expense", "standing order", -500);
  // a rule into an unsigned category of the other kind does not apply
  insertRule.run(wsId, normalizeMerchant("synthetic unsigned rule"), -500, salary);
  const unsignedRule = mkTxn("expense", "synthetic unsigned rule", -500);

  // (c) cross-kind memory hits
  recordMerchantCategory(wsId, "synthetic signed memory", rent, "income", "user");
  recordMerchantCategory(wsId, "synthetic unsigned memory", salary, "income", "user");
  const signedMem = mkTxn("expense", "synthetic signed memory", -1200);
  const unsignedMem = mkTxn("expense", "synthetic unsigned memory", -1200);
  const memBefore = memoryCount();

  await categorizeWorkspaceTransactions(wsId, "RulePipe");

  assert.equal(row(hit).cat, rent);
  assert.equal(row(hit).source, "user");
  assert.equal(row(miss).cat, investment);

  assert.deepEqual(row(standing), { kind: "income", cat: rent, source: "user", review: 0 });
  assert.equal(
    db
      .prepare("SELECT COUNT(*) AS c FROM merchant_categories WHERE workspace_id = ? AND merchant_key = ?")
      .get(wsId, normalizeMerchant("standing order")).c,
    0
  );
  assert.equal(memoryCount(), memBefore);
  assert.deepEqual(
    { kind: row(unsignedRule).kind, cat: row(unsignedRule).cat },
    { kind: "expense", cat: null }
  );

  assert.equal(row(signedMem).cat, rent);
  assert.equal(row(signedMem).kind, "income");
  assert.deepEqual(
    { kind: row(unsignedMem).kind, cat: row(unsignedMem).cat },
    { kind: "expense", cat: null }
  );
});

test("createRule applies to the source row and, optionally, past matches in range", async () => {
  const rules = await import("../src/server/db/queries/categorization-rules.ts");
  const { wsId, mkCat, mkTxn, row, memoryCount } = await ruleFixture("RuleCreate");
  const rent = mkCat("Rent", "income", 1);
  const salary = mkCat("Salary", "income");
  const misc = mkCat("Misc", "expense");

  const source = mkTxn("income", "synthetic check", 6000, "2026-03-10", salary);
  const pastIn = mkTxn("income", "synthetic check", 6000, "2026-02-10", salary);
  const pastIn2 = mkTxn("income", "Synthetic  CHECK", 6000, "2026-01-10", salary);
  const pastOut = mkTxn("income", "synthetic check", 6000, "2025-06-10", salary);
  const otherAmount = mkTxn("income", "synthetic check", 6100, "2026-02-10", salary);

  assert.equal(rules.countRuleMatches(wsId, source, "2026-01-01", null), 2);
  assert.equal(rules.countRuleMatches(wsId, source, null, null), 3);

  const first = rules.createRule(wsId, {
    transactionId: source, categoryId: rent, validFrom: "2026-01-01", validUntil: null, applyToPast: false,
  });
  assert.equal(first.applied, 0);
  assert.equal(first.rule.merchantKey, "synthetic check");
  assert.equal(first.rule.amount, 6000);
  assert.equal(row(source).cat, rent);
  assert.equal(row(source).source, "user");
  for (const id of [pastIn, pastIn2, pastOut, otherAmount]) assert.equal(row(id).cat, salary);
  assert.equal(memoryCount(), 0);

  assert.equal(rules.deleteRule(wsId, first.rule.id), true);
  assert.equal(rules.listRules(wsId).length, 0);

  const second = rules.createRule(wsId, {
    transactionId: source, categoryId: rent, validFrom: "2026-01-01", validUntil: "2028-03-31", applyToPast: true,
  });
  assert.equal(second.applied, 2);
  for (const id of [source, pastIn, pastIn2]) assert.equal(row(id).cat, rent);
  for (const id of [pastOut, otherAmount]) assert.equal(row(id).cat, salary);
  assert.equal(memoryCount(), 0);

  assert.equal(rules.findMatchingRule(wsId, "SYNTHETIC CHECK", 5999.999999, "2026-05-01")?.id, second.rule.id);
  assert.equal(rules.findMatchingRule(wsId, "synthetic check", 6000, "2028-04-01"), null);

  // ending soon
  assert.deepEqual(rules.getEndingRules(wsId, "2028-02-29"), []);
  const ending = rules.getEndingRules(wsId, "2028-03-01");
  assert.equal(ending.length, 1);
  assert.deepEqual(ending[0], {
    id: second.rule.id, description: "synthetic check", amount: 6000,
    categoryId: rent, categoryName: "Rent", validUntil: "2028-03-31",
  });
  assert.equal(rules.dismissRuleEnd(wsId, second.rule.id), true);
  assert.deepEqual(rules.getEndingRules(wsId, "2028-04-15"), []);
  assert.equal(rules.extendRule(wsId, second.rule.id, "2028-10-31"), true);
  assert.equal(rules.listRules(wsId)[0].endDismissed, false);
  assert.deepEqual(rules.getEndingRules(wsId, "2028-04-15"), []);
  assert.equal(rules.getEndingRules(wsId, "2028-10-01").length, 1);
  assert.equal(rules.extendRule(wsId, second.rule.id, "2025-01-01"), false);
  assert.equal(rules.deleteRule(wsId + 999, second.rule.id), false);

  // a cross-kind rule into an unsigned category is refused and writes nothing
  const expenseRow = mkTxn("expense", "synthetic fee", -500, "2026-03-10", misc);
  assert.throws(
    () => rules.createRule(wsId, {
      transactionId: expenseRow, categoryId: salary, validFrom: null, validUntil: null, applyToPast: true,
    }),
    (err) => err instanceof rules.RuleError && err.reason === "cross_kind_not_signed"
  );
  assert.equal(row(expenseRow).cat, misc);
  assert.equal(rules.listRules(wsId).length, 1);
});

test("rows filed by a rule do not teach the history vote", async () => {
  const { normalizeMerchant } = await import("../src/server/lib/merchant-memory.ts");
  const { categorizeWorkspaceTransactions } = await import("../src/server/sync/categorization.ts");
  const { db, wsId, mkCat, mkTxn, row, memoryCount } = await ruleFixture("RuleHistory");
  const rent = mkCat("Rent", "income", 1);
  mkCat("Groceries", "expense");
  db.prepare(
    "INSERT INTO categorization_rules (workspace_id, merchant_key, amount, category_id) VALUES (?, ?, ?, ?)"
  ).run(wsId, normalizeMerchant("synthetic check deposit"), 6000, rent);
  const ruled = [];
  for (let m = 1; m <= 6; m += 1) {
    ruled.push(mkTxn("income", "synthetic check deposit", 6000, `2026-0${m}-05`));
  }
  await categorizeWorkspaceTransactions(wsId, "RuleHistory");
  for (const id of ruled) assert.equal(row(id).cat, rent);
  assert.equal(memoryCount(), 0);

  const other = mkTxn("income", "synthetic check deposit", 6100, "2026-07-05");
  await categorizeWorkspaceTransactions(wsId, "RuleHistory");
  assert.notEqual(row(other).cat, rent);
  assert.equal(row(other).cat, null);
});

test("needs attention lists a rule from 30 days before its end until extended or dismissed", async () => {
  const rules = await import("../src/server/db/queries/categorization-rules.ts");
  const { getNeedsAttentionCounts } = await import("../src/server/db/queries/home.ts");
  const { wsId, mkCat, mkTxn } = await ruleFixture("RuleAttention");
  const rent = mkCat("Rent", "income", 1);
  const source = mkTxn("income", "synthetic standing order", 6000, "2026-03-10");
  const { rule } = rules.createRule(wsId, {
    transactionId: source, categoryId: rent, validFrom: null, validUntil: "2027-06-30", applyToPast: true,
  });
  const ending = (today) => getNeedsAttentionCounts(wsId, undefined, today).endingRules;

  assert.deepEqual(ending("2027-05-30"), []);
  assert.deepEqual(ending("2027-05-31").map((r) => r.id), [rule.id]);
  assert.equal(ending("2027-05-31")[0].categoryName, "Rent");
  assert.deepEqual(ending("2027-08-15").map((r) => r.id), [rule.id]);

  assert.equal(rules.extendRule(wsId, rule.id, "2027-12-31"), true);
  assert.deepEqual(ending("2027-08-15"), []);
  assert.deepEqual(ending("2027-12-01").map((r) => r.id), [rule.id]);

  assert.equal(rules.dismissRuleEnd(wsId, rule.id), true);
  assert.deepEqual(ending("2027-12-15"), []);
  assert.deepEqual(ending("2028-02-01"), []);
});

test("createProperty seeds the property's categories once and links them", async () => {
  const props = await import("../src/server/db/queries/properties.ts");
  const { getCategoryByName } = await import("../src/server/db/queries/categories.ts");
  const { db, wsId, mkCat } = await ruleFixture("PropSeed");
  // An existing unsigned income Rent is reused and marked signed.
  const existingRent = mkCat("Rent", "income");

  assert.equal(props.getProperty(wsId), null);
  const property = props.createProperty(wsId, { name: "Synthetic flat", purchaseDate: "2020-05-15" });
  assert.deepEqual(property, {
    id: property.id, name: "Synthetic flat", purchaseDate: "2020-05-15", details: [],
  });
  assert.deepEqual(props.getProperty(wsId), property);

  const realEstate = getCategoryByName(wsId, "Real Estate", "expense");
  const mortgage = getCategoryByName(wsId, "Mortgage", "expense");
  const expenses = getCategoryByName(wsId, "Property Expenses", "expense");
  const rent = getCategoryByName(wsId, "Rent", "income");
  assert.equal(rent.id, existingRent);
  assert.equal(rent.signed, true);
  assert.equal(realEstate.parentId, null);
  assert.equal(mortgage.parentId, realEstate.id);
  assert.equal(expenses.parentId, realEstate.id);
  for (const c of [realEstate, mortgage, expenses]) {
    assert.equal(c.budgetMode, "tracking");
    assert.match(c.description, /rental/i);
  }
  assert.equal(
    db.prepare("SELECT COUNT(*) AS c FROM categories WHERE workspace_id = ? AND name = 'Rent'").get(wsId).c,
    1
  );
  const links = db
    .prepare("SELECT category_id AS cat, role FROM property_categories WHERE property_id = ? ORDER BY role")
    .all(property.id);
  assert.deepEqual(links, [
    { cat: expenses.id, role: "expense" },
    { cat: mortgage.id, role: "mortgage" },
    { cat: rent.id, role: "rent" },
  ]);

  // A second property reuses the categories instead of duplicating them.
  const before = db.prepare("SELECT COUNT(*) AS c FROM categories WHERE workspace_id = ?").get(wsId).c;
  props.createProperty(wsId, { name: "Second synthetic flat", purchaseDate: null });
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM categories WHERE workspace_id = ?").get(wsId).c, before);

  const updated = props.updateProperty(wsId, property.id, {
    name: "Renamed flat",
    details: [{ label: "Water meter", value: "000-000" }],
  });
  assert.deepEqual(updated, {
    id: property.id, name: "Renamed flat", purchaseDate: "2020-05-15",
    details: [{ label: "Water meter", value: "000-000" }],
  });
  assert.equal(props.updateProperty(wsId, property.id, { purchaseDate: null }).purchaseDate, null);
  assert.equal(props.updateProperty(wsId + 999, property.id, { name: "x" }), null);
});

test("ledger rows: completed bank rows in linked categories plus manual entries", async () => {
  const props = await import("../src/server/db/queries/properties.ts");
  const { getRealEstateHandler } = await import("../src/server/api-handlers/real-estate.ts");
  const { getCategoryByName, deleteCategory } = await import("../src/server/db/queries/categories.ts");
  const { normalizeMerchant } = await import("../src/server/lib/merchant-memory.ts");
  const { db, wsId, mkTxn } = await ruleFixture("PropLedger");
  const other = await ruleFixture("PropLedgerOther");

  const property = props.createProperty(wsId, { name: "Synthetic flat", purchaseDate: "2026-01-10" });
  const rent = getCategoryByName(wsId, "Rent", "income");
  const mortgage = getCategoryByName(wsId, "Mortgage", "expense");

  const check = mkTxn("income", "synthetic check", 6000, "2026-03-05", rent.id);
  const rebate = mkTxn("income", "synthetic rebate", -500, "2026-03-07", rent.id);
  const mortgageRow = mkTxn("expense", "synthetic mortgage", -7000, "2026-03-01", mortgage.id);
  const pending = mkTxn("income", "synthetic pending check", 6000, "2026-03-20", rent.id);
  db.prepare("UPDATE transactions SET status = 'pending' WHERE id = ?").run(pending);
  mkTxn("expense", "synthetic unlinked", -100, "2026-03-02", null);

  const entry = props.addPropertyEntry(wsId, property.id, {
    date: "2026-01-10", type: "purchase", amount: -500000, description: "Synthetic purchase",
  });
  assert.equal(entry.type, "purchase");
  assert.equal(props.addPropertyEntry(other.wsId, property.id, {
    date: "2026-01-10", type: "rent", amount: 1, description: null,
  }), null);

  const rows = props.getPropertyLedgerRows(wsId, property.id);
  const key = (r) => `${r.source}:${r.id}`;
  assert.deepEqual(rows.map(key).sort(), [
    `bank:${check}`, `bank:${mortgageRow}`, `bank:${rebate}`, `manual:${entry.id}`,
  ].sort());
  assert.deepEqual(rows.find((r) => r.id === rebate && r.source === "bank"), {
    id: rebate, source: "bank", date: "2026-03-07", amount: -500, role: "rent", description: "synthetic rebate",
  });
  assert.deepEqual(rows.find((r) => r.source === "manual"), {
    id: entry.id, source: "manual", date: "2026-01-10", amount: -500000, role: "purchase",
    description: "Synthetic purchase",
  });

  // Entry update and delete are scoped by workspace.
  assert.equal(props.updatePropertyEntry(other.wsId, entry.id, {
    date: "2026-01-11", type: "purchase", amount: -1, description: null,
  }), null);
  const edited = props.updatePropertyEntry(wsId, entry.id, {
    date: "2026-01-11", type: "purchase", amount: -450000, description: null,
  });
  assert.equal(edited.amount, -450000);
  const temp = props.addPropertyEntry(wsId, property.id, {
    date: "2026-02-01", type: "rent", amount: 6000, description: null,
  });
  assert.equal(props.deletePropertyEntry(other.wsId, temp.id), false);
  assert.equal(props.deletePropertyEntry(wsId, temp.id), true);

  // Another workspace sees nothing.
  assert.equal(props.getProperty(other.wsId), null);
  assert.deepEqual(props.getPropertyLedgerRows(other.wsId, property.id), []);
  const ctx = (workspaceId) => ({
    workspaceId, query: new URLSearchParams(), params: {}, now: new Date(2026, 3, 15), nextScheduledSync: null,
  });
  assert.deepEqual(getRealEstateHandler(ctx(other.wsId)).body, { property: null, ledger: null });

  const res = getRealEstateHandler(ctx(wsId));
  assert.equal(res.status, 200);
  assert.equal(res.body.property.id, property.id);
  const march = res.body.ledger.months.find((m) => m.month === "2026-03");
  assert.equal(march.rent, 5500);
  assert.equal(march.mortgage, -7000);
  assert.equal(res.body.ledger.months.at(-1).month, "2026-04");
  assert.equal(res.body.ledger.totals.purchase, -450000);

  // Deleting a linked category drops its link and its rules; the page still works.
  db.prepare(
    "INSERT INTO categorization_rules (workspace_id, merchant_key, amount, category_id) VALUES (?, ?, ?, ?)"
  ).run(wsId, normalizeMerchant("synthetic mortgage"), -7000, mortgage.id);
  assert.equal(deleteCategory(wsId, mortgage.id).ok, true);
  assert.equal(
    db.prepare("SELECT COUNT(*) AS c FROM property_categories WHERE category_id = ?").get(mortgage.id).c,
    0
  );
  assert.equal(
    db.prepare("SELECT COUNT(*) AS c FROM categorization_rules WHERE category_id = ?").get(mortgage.id).c,
    0
  );
  const after = getRealEstateHandler(ctx(wsId));
  assert.equal(after.status, 200);
  assert.ok(after.body.ledger);
  assert.equal(after.body.ledger.months.find((m) => m.month === "2026-03").mortgage, 0);
  assert.equal(after.body.ledger.months.find((m) => m.month === "2026-03").rent, 5500);
});

test("deleting a signed category resets the kind of rows it flipped", async () => {
  const { deleteCategory } = await import("../src/server/db/queries/categories.ts");
  const { wsId, mkCat, mkTxn, row } = await ruleFixture("DeleteFlipped");
  const rent = mkCat("Rent", "income", 1);
  const misc = mkCat("Misc", "expense");

  // A bank debit filed under signed income Rent was flipped to income.
  const rebate = mkTxn("income", "synthetic rebate", -500, "2026-03-12", rent);
  const check = mkTxn("income", "synthetic check", 6000, "2026-03-10", rent);
  // A bank credit marked as an expense by hand, in an unsigned category.
  const manual = mkTxn("expense", "synthetic deposit", 300, "2026-03-11", misc);

  const deleted = deleteCategory(wsId, rent);
  assert.equal(deleted.ok, true);
  assert.deepEqual(row(rebate), { kind: "expense", cat: null, source: null, review: 0 });
  assert.deepEqual(row(check), { kind: "income", cat: null, source: null, review: 0 });

  // Unsigned categories never flip rows, so a hand-set kind is kept.
  assert.equal(deleteCategory(wsId, misc).ok, true);
  assert.deepEqual({ kind: row(manual).kind, cat: row(manual).cat }, { kind: "expense", cat: null });
});

test("counts both ways cannot be turned off while the category holds the other kind", async () => {
  const { updateCategorySigned, getCategoryById } = await import("../src/server/db/queries/categories.ts");
  const { applyCategoryDecision } = await import("../src/server/lib/category-decisions.ts");
  const { wsId, mkCat, mkTxn, row } = await ruleFixture("SignedOff");
  const rent = mkCat("Rent", "income", 1);
  const fees = mkCat("Fees", "expense");

  const rebate = mkTxn("expense", "synthetic rebate", -500, "2026-03-12", null);
  assert.deepEqual(applyCategoryDecision(wsId, rebate, rent, { learn: false }), { ok: true });
  assert.equal(row(rebate).kind, "income");

  assert.equal(updateCategorySigned(wsId, rent, false), "holds-other-kind");
  assert.equal(getCategoryById(wsId, rent).signed, true);

  // Moving the row back to its natural kind needs no signed category.
  assert.deepEqual(applyCategoryDecision(wsId, rebate, fees, { learn: false }), { ok: true });
  assert.equal(row(rebate).kind, "expense");
  assert.equal(updateCategorySigned(wsId, rent, false), "ok");
  assert.equal(getCategoryById(wsId, rent).signed, false);
  assert.equal(updateCategorySigned(wsId, rent, true), "ok");
  assert.equal(updateCategorySigned(wsId + 999, rent, false), "not-found");
});
