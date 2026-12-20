// End-to-end test of `npm run eval:categorization`: the CLI runs as a child
// process against a synthetic source database in a temp dir and a fake Ollama
// HTTP server on a random port. Nothing here reads data/ or transactions/.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { registerHooks } from "node:module";
import Database from "better-sqlite3";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { buildLeumiWorkbook, excelSerial } from "./import-workbook-test-helpers.mjs";

const repoRoot = process.cwd();
const srcRoot = path.join(repoRoot, "src");
const CLI = path.join(repoRoot, "scripts", "eval-categorization.mjs");
const MODEL = "synthetic-eval-model:1b";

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

// ---------- fake Ollama ----------

let mode = "ok";
let chatCalls = 0;
let lastNumCtx = null;

function firstCategory(prompt) {
  const block = prompt.split("Categories (use ONLY these names):\n")[1] ?? "";
  for (const line of block.split("\n")) {
    const m = line.match(/^\s*- (.+?)(?: - .*)?$/);
    if (m) return m[1];
  }
  return "Unknown";
}

// "offload-until-4096": the model spills until a call loads it at num_ctx 4096.
function offloadedNow() {
  if (mode === "offload") return true;
  if (mode === "offload-until-4096") return lastNumCtx !== 4096;
  return false;
}

const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    res.setHeader("Content-Type", "application/json");
    if (req.method === "GET" && req.url === "/api/ps") {
      const size = 1000;
      res.end(
        JSON.stringify({
          models: [{ name: MODEL, model: MODEL, size, size_vram: offloadedNow() ? 400 : size }],
        })
      );
      return;
    }
    if (req.method === "POST" && req.url === "/api/chat") {
      chatCalls += 1;
      const request = JSON.parse(body);
      lastNumCtx = request.options.num_ctx;
      const prompt = request.messages.find((m) => m.role === "user").content;
      const section = prompt.split("\nTransactions:\n")[1]?.split("\n\nReturn ONLY")[0] ?? "";
      const count = section.split("\n").filter((l) => /^\d+: "/.test(l)).length;
      const name = firstCategory(prompt);
      const answers = Array.from({ length: count }, (_, index) => ({
        index,
        categoryName: name,
        confidence: 6,
      }));
      res.end(
        JSON.stringify({
          message: { content: JSON.stringify(answers) },
          // "truncate-output": the prompt fits, but prompt plus answer reaches num_ctx.
          prompt_eval_count:
            mode === "truncate" ? request.options.num_ctx : mode === "truncate-output" ? request.options.num_ctx - 40 : 900,
          eval_count: 40,
        })
      );
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const ollamaUrl = `http://127.0.0.1:${server.address().port}`;

// ---------- synthetic source database ----------

const srcDir = mkdtempSync(path.join(os.tmpdir(), "spent-eval-cli-src-"));
process.env.SPENT_DATA_DIR = srcDir;
const SOURCE_DB = path.join(srcDir, "spent.db");

const { getDb } = await import("../src/server/db/index.ts");
const { setGlobalSetting } = await import("../src/server/db/queries/settings.ts");

function seed() {
  const db = getDb();
  const ws = Number(
    db.prepare("INSERT INTO workspaces (name, slug) VALUES ('Personal', 'personal-eval')").run()
      .lastInsertRowid
  );
  const insertCat = db.prepare(
    `INSERT INTO categories (workspace_id, name, color, kind, description, parent_id)
     VALUES (?, ?, '#000000', ?, ?, ?)`
  );
  const cat = (name, kind, description = null, parentId = null) =>
    Number(insertCat.run(ws, name, kind, description, parentId).lastInsertRowid);
  const food = cat("Food", "expense", "Food group");
  const cats = {
    Groceries: cat("Groceries", "expense", "Supermarkets", food),
    Restaurants: cat("Restaurants", "expense", null, food),
    Utilities: cat("Utilities", "expense", "Power and water"),
    Salary: cat("Salary", "income", "Monthly pay"),
  };
  const syncRun = Number(
    db
      .prepare(
        `INSERT INTO sync_runs (workspace_id, provider, started_at, status, scrape_from_date)
         VALUES (?, 'hapoalim_bank_account', '2026-01-01', 'completed', '2026-01-01')`
      )
      .run(ws).lastInsertRowid
  );
  const insertTxn = db.prepare(
    `INSERT INTO transactions
       (workspace_id, account_number, date, processed_date, original_amount,
        original_currency, charged_amount, description, memo, type, status,
        provider, sync_run_id, dedup_hash, kind, category_id, category_source)
     VALUES (?, '000-000000/00', ?, ?, ?, 'ILS', ?, ?, NULL, 'normal', 'completed', ?, ?, ?, ?, ?, 'user')`
  );
  let n = 0;
  const add = (description, amount, category, provider = "hapoalim_bank_account", date = null) => {
    n += 1;
    const day = date ?? `2026-0${1 + (n % 9)}-${String(1 + (n % 27)).padStart(2, "0")}`;
    return Number(insertTxn.run(
      ws,
      day,
      day,
      amount,
      amount,
      description,
      provider,
      syncRun,
      `eval-cli-hash-${n}`,
      amount > 0 && provider !== "max_bill" ? "income" : "expense",
      cats[category]
    ).lastInsertRowid);
  };
  for (let i = 0; i < 4; i++) bankIds.push(add("Synthetic Market A", -50 - i, "Groceries"));
  for (let i = 0; i < 3; i++) add("Synthetic Market B", -40 - i, "Groceries");
  for (let i = 0; i < 3; i++) add("Synthetic Diner", -80 - i, "Restaurants");
  for (let i = 0; i < 2; i++) add("Synthetic Bistro", -70 - i, "Restaurants");
  for (let i = 0; i < 4; i++) add("Synthetic Power Co", -200 - i, "Utilities", "leumi_bank_account");
  for (let i = 0; i < 4; i++) add("Synthetic Employer Pay", 9000 + i, "Salary");
  // Out of the gold set: after --until.
  add("Synthetic Market A", -55, "Groceries", "hapoalim_bank_account", "2026-12-15");
  // Card rows: outside the v1 gold set (bank providers only); --gold v2 loads
  // them by id from card-gold/sample.json. One is dated after --until.
  for (let i = 0; i < 4; i++) cardIds.push(add(`Synthetic Card Shop ${i}`, -20 - i, "Groceries", "max_bill"));
  cardIds.push(add("Synthetic Card Late", -25, "Restaurants", "max_bill", "2026-12-10"));

  // Two confirmed trips for eval:exclusions. Trip A: two foreign rows during
  // it, one foreign member the test leaves out of the sample, and one domestic
  // row the trip misses.
  // Trip B: one foreign member that must never reach trip A's list.
  const insertTrip = db.prepare(
    `INSERT INTO trips (workspace_id, name, currency, start_date, end_date, status)
     VALUES (?, ?, ?, ?, ?, 'confirmed')`
  );
  const insertTripTxn = db.prepare(
    `INSERT INTO transactions
       (workspace_id, account_number, date, processed_date, original_amount,
        original_currency, charged_amount, description, memo, type, status,
        provider, sync_run_id, dedup_hash, kind, category_id, category_source)
     VALUES (?, '0000', ?, ?, ?, ?, ?, ?, NULL, 'normal', 'completed', 'max_bill', ?, ?, 'expense', ?, 'user')`
  );
  const tripTxn = (description, currency, day) => {
    n += 1;
    return Number(
      insertTripTxn.run(ws, day, day, -30, currency, -30, description, syncRun, `eval-cli-hash-${n}`, cats.Restaurants)
        .lastInsertRowid
    );
  };
  tripFixture.tripA = Number(insertTrip.run(ws, "Synthetic Trip A", "EUR", "2026-10-03", "2026-10-08").lastInsertRowid);
  tripFixture.tripB = Number(insertTrip.run(ws, "Synthetic Trip B", "USD", "2026-11-03", "2026-11-08").lastInsertRowid);
  tripFixture.foreign = [
    tripTxn("Synthetic Abroad Cafe", "EUR", "2026-10-04"),
    tripTxn("Synthetic Abroad Museum", "EUR", "2026-10-06"),
  ];
  tripFixture.unsampledMember = tripTxn("Synthetic Abroad Kiosk", "EUR", "2026-10-07");
  tripFixture.domestic = tripTxn("Synthetic Home Charge", "ILS", "2026-10-05");
  tripFixture.otherTrip = tripTxn("Synthetic Far Diner", "USD", "2026-11-04");

  setGlobalSetting("ai_provider", "ollama");
  setGlobalSetting("ai_ollama_url", ollamaUrl);
  setGlobalSetting("ai_ollama_model", MODEL);
  return 20;
}

const bankIds = [];
const cardIds = [];
const tripFixture = {};
const GOLD_COUNT = seed();
globalThis._db.close();
globalThis._db = undefined;

function fingerprint() {
  const bytes = readFileSync(SOURCE_DB);
  return {
    sha: createHash("sha256").update(bytes).digest("hex"),
    size: bytes.length,
    mtimeMs: statSync(SOURCE_DB).mtimeMs,
    files: readdirSync(srcDir).sort(),
  };
}

const SOURCE_BEFORE = fingerprint();
assert.deepEqual(SOURCE_BEFORE.files, ["spent.db"]);

const scratch = [];
function tempDir(prefix) {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

test.after(() => {
  server.close();
  for (const dir of [srcDir, ...scratch]) rmSync(dir, { recursive: true, force: true });
});

function runCli(args, { db = SOURCE_DB, copyParent = tempDir("spent-eval-cli-copy-") } = {}) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [
        "--conditions",
        "react-server",
        "--experimental-transform-types",
        CLI,
        "--db",
        db,
        "--tmp-dir",
        copyParent,
        "--min-free-ram-mb",
        "0",
        "--vram-fraction",
        "1",
        ...args,
      ],
      { cwd: repoRoot, env: { ...process.env, SPENT_DATA_DIR: srcDir }, timeout: 120_000 },
      (error, stdout, stderr) =>
        resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr, copyParent })
    );
  });
}

function assertSourceUntouchedAndCopyGone(result) {
  assert.deepEqual(fingerprint(), SOURCE_BEFORE, "source database must be unchanged");
  assert.deepEqual(readdirSync(result.copyParent), [], "temp copy must be deleted");
}

function runDirs(out) {
  const runs = path.join(out, "runs");
  return existsSync(runs) ? readdirSync(runs).sort() : [];
}

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

test("cli writes a run folder", async () => {
  mode = "ok";
  const out = tempDir("spent-eval-cli-out-");
  const first = await runCli(["--variant", "V0", "--runs", "1", "--halves", "tune,test", "--out", out]);
  assert.equal(first.code, 0, first.stderr);
  assertSourceUntouchedAndCopyGone(first);

  const [runId] = runDirs(out);
  const runDir = path.join(out, "runs", runId);
  const gold = readJson(path.join(runDir, "gold.json"));
  assert.equal(gold.length, GOLD_COUNT);

  const rows = readFileSync(path.join(runDir, "rows.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  assert.equal(rows.length, GOLD_COUNT);
  assert.deepEqual(
    rows.map((r) => r.rowId).sort((a, b) => a - b),
    gold.map((g) => g.id).sort((a, b) => a - b)
  );
  assert.ok(rows.every((r) => r.variant === "V0" && r.repeat === 1 && r.seed === 1));
  assert.ok(rows.some((r) => r.correct), "fake answers make some rows correct");
  assert.ok(rows.every((r) => JSON.stringify(r.config) === JSON.stringify({ numCtx: 8192, batchSize: 50, k: 0 })));

  const report = readFileSync(path.join(runDir, "report.md"), "utf8");
  assert.match(report, /Expected cost/);
  assert.match(report, /Brier/);
  const reportJson = readJson(path.join(runDir, "report.json"));
  assert.equal(reportJson.variants.V0.halves.tune.rows, 11);
  assert.equal(reportJson.variants.V0.halves.test.rows, 9);
  assert.ok(Number.isFinite(reportJson.variants.V0.halves.tune.expectedCost.mean));
  assert.ok(Number.isFinite(reportJson.variants.V0.halves.test.brier.mean));
  assert.ok(reportJson.variants.V0.halves.tune.perCategory.length > 0);
  assert.ok(Array.isArray(reportJson.variants.V0.halves.tune.confusion));
  const resources = reportJson.resources.filter((r) => r.variant === "V0");
  assert.equal(resources.length, 1);
  assert.ok(resources[0].samples >= 1, "the placement sample after the first call counts");
  assert.equal(resources[0].offloaded, "no");
  assert.deepEqual(resources[0].config, { numCtx: 8192, batchSize: 50, k: 0 });
  assert.match(report, /## Per-category accuracy/);
  assert.match(report, /## Top confusion pairs/);
  assert.match(report, /## Resources/);

  const meta = readJson(path.join(runDir, "meta.json"));
  assert.equal(meta.model, MODEL);
  assert.equal(meta.provider, "ollama");
  assert.equal(meta.gold.total, GOLD_COUNT);
  assert.deepEqual(meta.gold.leumi, { rows: 4, withStoredMemo: 0, withDetails: 0 });

  for (const file of ["prompts.jsonl", "resources.jsonl"]) {
    assert.ok(readFileSync(path.join(runDir, file), "utf8").trim().length > 0, file);
  }

  const splitBefore = readFileSync(path.join(out, "split.json"), "utf8");
  const second = await runCli(["--variant", "V0", "--runs", "1", "--out", out]);
  assert.equal(second.code, 0, second.stderr);
  assertSourceUntouchedAndCopyGone(second);
  assert.equal(readFileSync(path.join(out, "split.json"), "utf8"), splitBefore);
  assert.equal(runDirs(out).length, 2);
});

test("baseline that never fits exits 2 with the verdict", async () => {
  mode = "offload";
  const out = tempDir("spent-eval-cli-out-");
  const result = await runCli(["--variant", "V0", "--runs", "1", "--out", out]);
  mode = "ok";
  assert.equal(result.code, 2, result.stderr);
  assert.match(
    result.stderr,
    /Baseline does not fit on this machine within the resource limits\. The local-model approach is not relevant here\./
  );
  assertSourceUntouchedAndCopyGone(result);
  const meta = readJson(path.join(out, "runs", runDirs(out)[0], "meta.json"));
  assert.ok(meta.configChanges.length > 0, "back-off steps are logged");
});

test("samples from before the stepped-down model loaded do not count", async () => {
  mode = "offload-until-4096";
  lastNumCtx = null;
  const out = tempDir("spent-eval-cli-out-");
  const result = await runCli(["--variant", "V0", "--runs", "1", "--out", out]);
  mode = "ok";
  assert.equal(result.code, 0, result.stderr);
  assertSourceUntouchedAndCopyGone(result);
  const runDir = path.join(out, "runs", runDirs(out)[0]);
  const meta = readJson(path.join(runDir, "meta.json"));
  assert.equal(meta.configChanges.length, 1, JSON.stringify(meta.configChanges));
  assert.deepEqual(meta.configChanges[0].to, { numCtx: 4096, batchSize: 50, k: 0 });
  assert.equal(meta.variantStatus.V0, "ok");
  const rows = readFileSync(path.join(runDir, "rows.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const final = rows.filter((r) => !r.superseded);
  assert.ok(final.length > 0 && final.every((r) => r.config.numCtx === 4096 && !r.resourceLimited));
});

test("a crash-left WAL is recovered in the copy, never beside the source", async () => {
  mode = "ok";
  // A source with committed rows only in its -wal and no -shm: a crashed writer.
  const crashDir = tempDir("spent-eval-cli-crash-");
  const work = tempDir("spent-eval-cli-crash-work-");
  copyFileSync(SOURCE_DB, path.join(work, "spent.db"));
  const writer = new Database(path.join(work, "spent.db"));
  writer.pragma("journal_mode = WAL");
  writer.pragma("wal_autocheckpoint = 0");
  writer
    .prepare(
      `INSERT INTO transactions
         (workspace_id, account_number, date, processed_date, original_amount, original_currency,
          charged_amount, description, memo, type, status, provider, sync_run_id, dedup_hash, kind,
          category_id, category_source)
       SELECT workspace_id, account_number, date, processed_date, original_amount, original_currency,
          charged_amount, 'Synthetic WAL Row', memo, type, status, provider, sync_run_id,
          'eval-cli-wal-hash', kind, category_id, category_source
         FROM transactions WHERE description = 'Synthetic Market A' LIMIT 1`
    )
    .run();
  copyFileSync(path.join(work, "spent.db"), path.join(crashDir, "spent.db"));
  copyFileSync(path.join(work, "spent.db-wal"), path.join(crashDir, "spent.db-wal"));
  writer.close();
  const crashDb = path.join(crashDir, "spent.db");
  const before = readdirSync(crashDir).map((f) => [f, createHash("sha256").update(readFileSync(path.join(crashDir, f))).digest("hex")]);
  assert.deepEqual(before.map(([f]) => f), ["spent.db", "spent.db-wal"]);

  const out = tempDir("spent-eval-cli-out-");
  const result = await runCli(["--variant", "V0", "--runs", "1", "--out", out], { db: crashDb });
  assert.equal(result.code, 0, result.stderr);
  const after = readdirSync(crashDir).map((f) => [f, createHash("sha256").update(readFileSync(path.join(crashDir, f))).digest("hex")]);
  assert.deepEqual(after, before, "no -shm appears and the source files are unchanged");
  assert.deepEqual(readdirSync(result.copyParent), []);
  const gold = readJson(path.join(out, "runs", runDirs(out)[0], "gold.json"));
  assert.ok(gold.some((g) => g.description === "Synthetic WAL Row"), "the WAL's committed row reaches the gold set");
});

test("--k must be a non-negative integer", async () => {
  const out = tempDir("spent-eval-cli-out-");
  for (const k of ["-1", "2.5", "abc"]) {
    const result = await runCli(["--variant", "V5", `--k=${k}`, "--out", out]);
    assert.equal(result.code, 1, k);
    assert.match(result.stderr, /--k must be a non-negative integer/);
    assertSourceUntouchedAndCopyGone(result);
  }
});

test("truncation stops the variant and exits non-zero", async () => {
  mode = "truncate";
  const before = chatCalls;
  const out = tempDir("spent-eval-cli-out-");
  const result = await runCli(["--variant", "V0", "--runs", "2", "--batch-size", "5", "--out", out]);
  mode = "ok";
  assert.equal(result.code, 3, result.stderr);
  assertSourceUntouchedAndCopyGone(result);
  assert.equal(chatCalls - before, 1, "no call after the first truncated one");
  const runDir = path.join(out, "runs", runDirs(out)[0]);
  const meta = readJson(path.join(runDir, "meta.json"));
  assert.deepEqual(meta.truncation, [{ variant: "V0", message: "truncated at num_ctx 8192, raise --num-ctx" }]);
  assert.match(readFileSync(path.join(runDir, "report.md"), "utf8"), /truncated at num_ctx 8192/);
});

test("output tokens count toward truncation", async () => {
  mode = "truncate-output";
  const before = chatCalls;
  const out = tempDir("spent-eval-cli-out-");
  const result = await runCli(["--variant", "V0", "--runs", "1", "--batch-size", "5", "--out", out]);
  mode = "ok";
  assert.equal(result.code, 3, result.stderr);
  assertSourceUntouchedAndCopyGone(result);
  assert.equal(chatCalls - before, 1, "no call after the first truncated one");
  const runDir = path.join(out, "runs", runDirs(out)[0]);
  const rows = readFileSync(path.join(runDir, "rows.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(rows[0].truncated);
  assert.equal(rows[0].outputTokens, 40);
  const report = readFileSync(path.join(runDir, "report.md"), "utf8");
  assert.match(report, /prompt_eval_count/);
  const meta = readJson(path.join(runDir, "meta.json"));
  assert.ok(meta.warnings.some((w) => /prompt_eval_count/.test(w)));
});

test("leumi file adds its notes to the gold rows and the prompt", async () => {
  mode = "ok";
  const out = tempDir("spent-eval-cli-out-");
  const leumiFile = path.join(out, "synthetic-leumi.xlsx");
  // Two rows match seeded Leumi rows by date and amount; the third matches none.
  const workbook = await buildLeumiWorkbook([
    [excelSerial("2026-05-14"), excelSerial("2026-05-14"), "Synthetic Power Co", 7770001, 200, "", 1000, "", "Synthetic note one"],
    [excelSerial("2026-06-15"), excelSerial("2026-06-15"), "Synthetic Power Co", 7770002, 201, "", 800, "", ""],
    [excelSerial("2026-06-20"), excelSerial("2026-06-20"), "Synthetic Other", 7770003, 5, "", 795, "", "Unmatched note"],
  ]);
  writeFileSync(leumiFile, workbook);

  const result = await runCli(["--variant", "V1", "--runs", "1", "--leumi-file", leumiFile, "--out", out]);
  assert.equal(result.code, 0, result.stderr);
  assertSourceUntouchedAndCopyGone(result);

  const runDir = path.join(out, "runs", runDirs(out)[0]);
  const meta = readJson(path.join(runDir, "meta.json"));
  assert.deepEqual(meta.leumi, { matched: 2, unmatchedStored: 2, unmatchedFile: 1, withDetails: 1 });
  assert.deepEqual(meta.gold.leumi, { rows: 4, withStoredMemo: 0, withDetails: 1 });
  const gold = readJson(path.join(runDir, "gold.json"));
  assert.deepEqual(
    gold.filter((g) => g.details !== null).map((g) => g.details),
    ["Synthetic note one"]
  );
  const prompts = readFileSync(path.join(runDir, "prompts.jsonl"), "utf8");
  const v1Prompts = prompts
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l))
    .filter((p) => p.type === "user" && p.variant === "V1");
  assert.ok(v1Prompts.some((p) => p.userPrompt.includes("Synthetic note one")));
});

test("--gold v2 merges bank rows and the card sample minus both exclusion lists", async () => {
  mode = "ok";
  const out = tempDir("spent-eval-cli-out-");
  const writeOut = (rel, value) => {
    mkdirSync(path.dirname(path.join(out, rel)), { recursive: true });
    writeFileSync(path.join(out, rel), JSON.stringify(value));
  };
  // Four sampled card rows (one after --until, which v2 still loads by id);
  // one is excluded by the card list. One bank row is excluded by the bank list.
  const sampled = [cardIds[0], cardIds[1], cardIds[2], cardIds[4]];
  writeOut("card-gold/sample.json", {
    rows: Object.fromEntries(sampled.map((id, i) => [id, { weight: 2 + i, stratum: `s${i % 2}`, extra: "ignored" }])),
  });
  writeOut("card-gold/exclusions.json", { ids: [cardIds[1]], tripId: 9, added: [] });
  writeOut("gold-exclusions.json", { ids: [bankIds[0]] });

  const result = await runCli(["--gold", "v2", "--variant", "V0", "--runs", "1", "--out", out]);
  assert.equal(result.code, 0, result.stderr);
  assertSourceUntouchedAndCopyGone(result);
  const runDir = path.join(out, "runs", runDirs(out)[0]);
  const gold = readJson(path.join(runDir, "gold.json"));
  assert.equal(gold.length, GOLD_COUNT - 1 + 3);
  const cards = gold.filter((g) => g.source === "card");
  assert.deepEqual(
    cards.map((g) => g.id).sort((a, b) => a - b),
    [cardIds[0], cardIds[2], cardIds[4]]
  );
  assert.deepEqual(
    cards.sort((a, b) => a.id - b.id).map((g) => [g.weight, g.stratum]),
    [
      [2, "s0"],
      [4, "s0"],
      [5, "s1"],
    ]
  );
  assert.ok(gold.filter((g) => g.source === "bank").every((g) => g.weight === 1 && g.stratum === null));
  assert.ok(!gold.some((g) => g.id === bankIds[0]));
  const meta = readJson(path.join(runDir, "meta.json"));
  assert.equal(meta.args.gold, "v2");
  assert.equal(meta.excluded.cardExclusionList, 1);

  // v1 (the default) ignores the card sample.
  const v1 = await runCli(["--variant", "V0", "--runs", "1", "--out", out]);
  assert.equal(v1.code, 0, v1.stderr);
  const v1Dir = path.join(out, "runs", runDirs(out).find((d) => !runDir.endsWith(d)));
  assert.ok(readJson(path.join(v1Dir, "gold.json")).every((g) => g.source === "bank"));
});

const EXCLUSIONS_CLI = path.join(repoRoot, "scripts", "eval-card-exclusions.mjs");

function runExclusionsCli(args, { copyParent = tempDir("spent-eval-cli-copy-") } = {}) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [
        "--conditions",
        "react-server",
        "--experimental-transform-types",
        EXCLUSIONS_CLI,
        "--db",
        SOURCE_DB,
        "--tmp-dir",
        copyParent,
        ...args,
      ],
      { cwd: repoRoot, env: { ...process.env, SPENT_DATA_DIR: srcDir }, timeout: 120_000 },
      (error, stdout, stderr) =>
        resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr, copyParent })
    );
  });
}

test("eval:exclusions writes members of the given trip plus added ids", async () => {
  const out = tempDir("spent-eval-cli-out-");
  const { foreign, domestic, otherTrip, unsampledMember, tripA } = tripFixture;
  const sampled = [...foreign, domestic, otherTrip, cardIds[0]];
  mkdirSync(path.join(out, "card-gold"), { recursive: true });
  writeFileSync(
    path.join(out, "card-gold", "sample.json"),
    JSON.stringify({ rows: Object.fromEntries(sampled.map((id) => [id, { weight: 2, stratum: "s" }])) })
  );

  const result = await runExclusionsCli(["--trip", String(tripA), "--add", String(domestic), "--out", out]);
  assert.equal(result.code, 0, result.stderr);
  assertSourceUntouchedAndCopyGone(result);
  const written = readJson(path.join(out, "card-gold", "exclusions.json"));
  assert.deepEqual(written, {
    ids: [...foreign, unsampledMember, domestic].sort((a, b) => a - b),
    tripId: tripA,
    added: [domestic],
    sampledMembers: 2,
  });
  assert.ok(!written.ids.includes(otherTrip), "a row of another trip never enters the list");
  assert.ok(written.ids.includes(unsampledMember), "members outside the sample are listed too");
  const printed = `${result.stdout}\n${result.stderr}`;
  assert.doesNotMatch(printed, /Synthetic/, "never prints a trip name or a description");
  assert.match(result.stdout, /Members of trip \d+: 3\b/);
  assert.match(result.stdout, /Sampled members of trip \d+: 2\b/);
  assert.match(result.stdout, /Excluded ids written: 4\b/);
});

test("eval:exclusions refuses an unknown trip and a missing --trip", async () => {
  const out = tempDir("spent-eval-cli-out-");
  mkdirSync(path.join(out, "card-gold"), { recursive: true });
  writeFileSync(path.join(out, "card-gold", "sample.json"), JSON.stringify({ rows: {} }));

  const unknown = await runExclusionsCli(["--trip", "9999", "--out", out]);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /trip 9999/i);
  assert.equal(existsSync(path.join(out, "card-gold", "exclusions.json")), false);
  assertSourceUntouchedAndCopyGone(unknown);

  const missing = await runExclusionsCli(["--out", out]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /--trip/);

  const badAdd = await runExclusionsCli(["--trip", String(tripFixture.tripA), "--add", "x", "--out", out]);
  assert.equal(badAdd.code, 1);
  assert.match(badAdd.stderr, /--add/);
});

test("--gold v2 without the card sample is a usage error naming the file", async () => {
  const out = tempDir("spent-eval-cli-out-");
  const result = await runCli(["--gold", "v2", "--variant", "V0", "--out", out]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /card-gold[\\/]sample\.json/);
  assertSourceUntouchedAndCopyGone(result);

  const bad = await runCli(["--gold", "v3", "--variant", "V0", "--out", out]);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /--gold must be v1 or v2/);
});

test("refuses an output folder git tracks", async () => {
  const out = path.join(repoRoot, "scripts", "eval-cli-should-not-exist");
  const result = await runCli(["--variant", "V0", "--out", out]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /git-ignored/);
  assert.equal(existsSync(out), false);
  assertSourceUntouchedAndCopyGone(result);
});

test("V4 without conventions exits with a clear message", async () => {
  const out = tempDir("spent-eval-cli-out-");
  const result = await runCli(["--variant", "V4", "--out", out]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /V4 needs data\/eval\/conventions\.json/);
  assertSourceUntouchedAndCopyGone(result);
});

test("--check-conventions exits 0 with full coverage and 2 with a gap", async () => {
  mode = "ok";
  const out = tempDir("spent-eval-cli-out-");
  mkdirSync(path.join(out, "card-gold"), { recursive: true });
  writeFileSync(
    path.join(out, "card-gold", "sample.json"),
    JSON.stringify({ rows: { [cardIds[0]]: { weight: 2, stratum: "s" } } })
  );
  const conventionsFile = path.join(out, "conventions-v2.json");
  const full = { Food: "f", Groceries: "g", Restaurants: "r", Utilities: "u", Salary: "s" };
  writeFileSync(conventionsFile, JSON.stringify(full));
  const callsBefore = chatCalls;

  const ok = await runCli(["--gold", "v2", "--variant", "V4", "--check-conventions", "--out", out]);
  assert.equal(ok.code, 0, ok.stderr);
  assertSourceUntouchedAndCopyGone(ok);
  assert.match(ok.stdout, /Missing \(0\)/);
  assert.match(ok.stdout, /Unknown \(0\)/);
  assert.match(ok.stdout, new RegExp(`Gold rows: ${GOLD_COUNT + 1}\\b`));
  assert.ok(existsSync(path.join(out, "split-v2.json")), "loads or creates the v2 split");
  assert.deepEqual(runDirs(out), [], "no run folder");
  assert.equal(chatCalls, callsBefore, "no model calls");

  const gap = { ...full, Pets: "p" };
  delete gap.Restaurants;
  writeFileSync(conventionsFile, JSON.stringify(gap));
  const missing = await runCli(["--gold", "v2", "--variant", "V4", "--check-conventions", "--out", out]);
  assert.equal(missing.code, 2, missing.stderr);
  assert.match(missing.stdout, /Missing \(1\): Restaurants/);
  assert.match(missing.stdout, /Unknown \(1\): Pets/);
  assert.doesNotMatch(missing.stdout, /Synthetic/, "prints category names only");
  assert.deepEqual(runDirs(out), []);
  assert.equal(chatCalls, callsBefore);

  // A v2 run with V4 refuses the same gap before any model call.
  const refused = await runCli(["--gold", "v2", "--variant", "V4", "--runs", "1", "--out", out]);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /Restaurants/);
  assert.deepEqual(runDirs(out), []);
  assert.equal(chatCalls, callsBefore);
});

test("report flags a variant whose decision rows mix configs", async () => {
  const { computeKpis, renderReport } = await import("./eval/cli-support.mjs");
  const metrics = await import("../src/lib/categorization-eval/metrics.ts");
  const row = (repeat, numCtx) => ({
    rowId: repeat,
    variant: "V0",
    repeat,
    half: "tune",
    normalizedDescription: "synthetic",
    gold: "Groceries",
    predicted: "Groceries",
    confidence: 6,
    correct: true,
    invalid: false,
    batchIndex: 0,
    truncated: false,
    resourceLimited: false,
    promptTokens: 100,
    durationMs: 10,
    config: { numCtx, batchSize: 50, k: 0 },
  });
  const rows = [row(1, 8192), row(2, 4096)];
  const meta = {
    runId: "synthetic",
    provider: "ollama",
    model: MODEL,
    args: { runs: 2 },
    warnings: [],
    variantStatus: { V0: "ok" },
    truncation: [],
    notFeasible: [],
    configChanges: [],
  };
  const kpis = computeKpis({ meta, decisionRows: rows, allRows: rows, variants: ["V0"], halves: ["tune"], metrics });
  assert.equal(kpis.variants.V0.configs.length, 2);
  assert.equal(kpis.variants.V0.halves.tune.repeats, 2);
  assert.match(renderReport({ meta, kpis, halves: ["tune"] }), /V0 mixes configs across repeats/);
});

test("prompt tokens per row divide by rows with known tokens", async () => {
  const { computeKpis } = await import("./eval/cli-support.mjs");
  const metrics = await import("../src/lib/categorization-eval/metrics.ts");
  const base = { variant: "V0", repeat: 1, half: "tune", gold: "Groceries", predicted: "Groceries", confidence: 6,
    correct: true, invalid: false, truncated: false, resourceLimited: false, durationMs: 10,
    config: { numCtx: 8192, batchSize: 50, k: 0 } };
  // Batch 0: four rows, 1000 tokens. Batch 1: two rows, tokens unknown.
  const rows = [
    ...[1, 2, 3, 4].map((id) => ({ ...base, rowId: id, normalizedDescription: `d${id}`, batchIndex: 0, promptTokens: 1000 })),
    ...[5, 6].map((id) => ({ ...base, rowId: id, normalizedDescription: `d${id}`, batchIndex: 1, promptTokens: null })),
  ];
  const meta = { runId: "synthetic", variantStatus: { V0: "ok" } };
  const kpis = computeKpis({ meta, decisionRows: rows, allRows: rows, variants: ["V0"], halves: ["tune"], metrics });
  assert.equal(kpis.variants.V0.promptTokensPerRow, 250);
  assert.equal(kpis.variants.V0.wallMsPerRow, 20 / 6);
});

test("per-category accuracy and top confusion pairs per variant and half", async () => {
  const { computeKpis, renderReport } = await import("./eval/cli-support.mjs");
  const metrics = await import("../src/lib/categorization-eval/metrics.ts");
  let id = 0;
  const r = (gold, predicted, { repeat = 1, invalid = false } = {}) => ({
    rowId: ++id, variant: "V0", repeat, half: "tune", normalizedDescription: `d${id}`, gold, predicted,
    confidence: 6, correct: !invalid && predicted === gold, invalid, batchIndex: 0, truncated: false,
    resourceLimited: false, promptTokens: 10, durationMs: 1, config: { numCtx: 8192, batchSize: 50, k: 0 },
  });
  const rows = [
    r("Groceries", "Groceries"), r("Groceries", "Groceries"), r("Groceries", "Restaurants"),
    r("Groceries", "Restaurants", { repeat: 2 }),
    r("Rent", "Utilities"), r("Rent", null, { invalid: true }), r("Rent", "Made Up", { invalid: true }),
  ];
  const meta = { runId: "synthetic", provider: "ollama", model: MODEL, args: { runs: 2 }, warnings: [],
    variantStatus: { V0: "ok" }, truncation: [], notFeasible: [], configChanges: [] };
  const kpis = computeKpis({ meta, decisionRows: rows, allRows: rows, variants: ["V0"], halves: ["tune"], metrics });
  const h = kpis.variants.V0.halves.tune;
  assert.deepEqual(h.perCategory, [
    { category: "Groceries", rows: 4, correct: 2, accuracy: 0.5 },
    { category: "Rent", rows: 3, correct: 0, accuracy: 0 },
  ]);
  assert.deepEqual(h.confusion, [
    { gold: "Groceries", predicted: "Restaurants", count: 2 },
    { gold: "Rent", predicted: "(no answer)", count: 1 },
    { gold: "Rent", predicted: "Made Up (not in list)", count: 1 },
    { gold: "Rent", predicted: "Utilities", count: 1 },
  ]);
  const md = renderReport({ meta, kpis, halves: ["tune"] });
  assert.match(md, /\| V0 \| tune \| Groceries \| 4 \| 0\.500 \|/);
  assert.match(md, /\| V0 \| tune \| Groceries \| Restaurants \| 2 \|/);
});

test("per-category stats and confusion pairs group by the scored gold label", async () => {
  const { computeKpis } = await import("./eval/cli-support.mjs");
  const metrics = await import("../src/lib/categorization-eval/metrics.ts");
  let id = 0;
  const r = (gold, goldScored, predicted) => ({
    rowId: ++id, variant: "V0", repeat: 1, half: "tune", normalizedDescription: `d${id}`, gold, goldScored, predicted,
    confidence: 6, correct: predicted === (goldScored ?? gold), invalid: false, batchIndex: 0, truncated: false,
    resourceLimited: false, promptTokens: 10, durationMs: 1, config: { numCtx: 8192, batchSize: 50, k: 0 },
  });
  const rows = [
    r("Trip Restaurants", "Restaurants", "Restaurants"),
    r("Trip Restaurants", "Restaurants", "Groceries"),
    r("Restaurants", "Restaurants", "Restaurants"),
    // Rows written before goldScored existed fall back to gold.
    r("Groceries", undefined, "Groceries"),
  ];
  const meta = { runId: "synthetic", variantStatus: { V0: "ok" } };
  const kpis = computeKpis({ meta, decisionRows: rows, allRows: rows, variants: ["V0"], halves: ["tune"], metrics });
  const h = kpis.variants.V0.halves.tune;
  assert.deepEqual(h.perCategory, [
    { category: "Groceries", rows: 1, correct: 1, accuracy: 1 },
    { category: "Restaurants", rows: 3, correct: 2, accuracy: 2 / 3 },
  ]);
  assert.deepEqual(h.confusion, [{ gold: "Restaurants", predicted: "Groceries", count: 1 }]);
});

test("balanced KPIs put a trip version in its everyday category's weight group", async () => {
  const { computeKpis } = await import("./eval/cli-support.mjs");
  const metrics = await import("../src/lib/categorization-eval/metrics.ts");
  let id = 0;
  const r = (gold, goldScored, predicted) => ({
    rowId: ++id, variant: "V0", repeat: 1, half: "tune", normalizedDescription: `d${id}`, gold, goldScored, predicted,
    confidence: 7, correct: predicted === goldScored, invalid: false, batchIndex: 0, truncated: false,
    resourceLimited: false, promptTokens: 10, durationMs: 1, config: { numCtx: 8192, batchSize: 50, k: 0 },
  });
  const rows = [
    r("Restaurants", "Restaurants", "Restaurants"),
    r("Restaurants", "Restaurants", "Restaurants"),
    r("Restaurants", "Restaurants", "Restaurants"),
    r("Trip Restaurants", "Restaurants", "Restaurants"),
    r("Trip Restaurants", "Restaurants", "Restaurants"),
    // The only error, a silent accept at confidence 7.
    r("Groceries", "Groceries", "Utilities"),
  ];
  const meta = { runId: "synthetic", variantStatus: { V0: "ok" } };
  const kpis = computeKpis({ meta, decisionRows: rows, allRows: rows, variants: ["V0"], halves: ["tune"], metrics });
  // Scored labels: groups Restaurants (5 rows) and rare (1 row), so the error
  // carries weight 1/2 and costs lambda * 1/2 = 5. Grouping by stored gold
  // would pool all six rows as rare: 10 / 6.
  const cost = kpis.variants.V0.halves.tune.expectedCost.mean;
  assert.ok(Math.abs(cost - 5) < 1e-9, `expected cost 5, got ${cost}`);
});

test("readTripCategoryOverrides reads trip-version id to everyday id", async () => {
  const { readTripCategoryOverrides } = await import("./eval/cli-support.mjs");
  const dir = tempDir("spent-eval-trip-overrides-");
  const file = path.join(dir, "trip-categories.json");
  assert.deepEqual([...readTripCategoryOverrides(file).entries()], []);
  writeFileSync(file, JSON.stringify({ 41: 7, "42": 8 }));
  assert.deepEqual([...readTripCategoryOverrides(file).entries()], [[41, 7], [42, 8]]);
  writeFileSync(file, JSON.stringify({ x: 7 }));
  assert.throws(() => readTripCategoryOverrides(file), /positive integer/);
  writeFileSync(file, JSON.stringify({ 41: "7" }));
  assert.throws(() => readTripCategoryOverrides(file), /positive integer/);
  writeFileSync(file, JSON.stringify([1, 2]));
  assert.throws(() => readTripCategoryOverrides(file), /expected an object/);
});

test("confusion pairs keep the top 10", async () => {
  const { computeKpis } = await import("./eval/cli-support.mjs");
  const metrics = await import("../src/lib/categorization-eval/metrics.ts");
  const rows = [];
  for (let k = 0; k < 12; k++) {
    for (let n = 0; n <= k; n++) {
      rows.push({ rowId: rows.length + 1, variant: "V0", repeat: 1, half: "tune", normalizedDescription: `d${rows.length}`,
        gold: "Groceries", predicted: `Wrong ${String(k).padStart(2, "0")}`, confidence: 6, correct: false, invalid: false,
        batchIndex: 0, truncated: false, resourceLimited: false, promptTokens: 10, durationMs: 1 });
    }
  }
  const meta = { runId: "synthetic", variantStatus: { V0: "ok" } };
  const kpis = computeKpis({ meta, decisionRows: rows, allRows: rows, variants: ["V0"], halves: ["tune"], metrics });
  const confusion = kpis.variants.V0.halves.tune.confusion;
  assert.equal(confusion.length, 10);
  assert.deepEqual(confusion.map((c) => c.count), [12, 11, 10, 9, 8, 7, 6, 5, 4, 3]);
});

test("resources per variant and config come from samples inside its attempts", async () => {
  const { summarizeResources } = await import("./eval/cli-support.mjs");
  const big = { numCtx: 8192, batchSize: 50, k: 0 };
  const small = { numCtx: 4096, batchSize: 50, k: 0 };
  const windows = [
    { variant: "V0", config: big, from: "2026-01-01T00:00:10.000Z", to: "2026-01-01T00:00:20.000Z" },
    { variant: "V0", config: small, from: "2026-01-01T00:00:20.000Z", to: "2026-01-01T00:00:30.000Z" },
    { variant: "V1", config: big, from: "2026-01-01T00:00:40.000Z", to: "2026-01-01T00:00:50.000Z" },
  ];
  const s = (sec, vramUsedMb, freeRamMb, offloaded) => ({
    measuredAt: `2026-01-01T00:00:${String(sec).padStart(2, "0")}.000Z`,
    vramUsedMb, vramTotalMb: vramUsedMb === null ? null : 24000, freeRamMb, offloaded,
  });
  const samples = [
    s(5, 100, 30000, null), // idle, before any attempt
    s(12, 20000, 12000, false),
    s(15, 23500, 9000, true),
    s(25, 18000, 15000, false),
    s(35, 1000, 1000, true), // between attempts
    s(45, null, 20000, null),
  ];
  assert.deepEqual(summarizeResources(samples, windows), [
    { variant: "V0", config: big, samples: 2, peakVramMb: 23500, vramTotalMb: 24000, minFreeRamMb: 9000, offloaded: "yes" },
    { variant: "V0", config: small, samples: 1, peakVramMb: 18000, vramTotalMb: 24000, minFreeRamMb: 15000, offloaded: "no" },
    { variant: "V1", config: big, samples: 1, peakVramMb: null, vramTotalMb: null, minFreeRamMb: 20000, offloaded: "unknown" },
  ]);
});

test("leumi gold counts: stored memo and matched details", async () => {
  const { leumiGoldCounts } = await import("./eval/cli-support.mjs");
  const rows = [
    { provider: "leumi_bank_account", memo: "Synthetic memo", details: "Synthetic details" },
    { provider: "leumi_bank_account", memo: "  ", details: null },
    { provider: "leumi_bank_account", memo: null, details: "Synthetic details" },
    { provider: "hapoalim_bank_account", memo: "Synthetic memo", details: null },
  ];
  assert.deepEqual(leumiGoldCounts(rows), { rows: 3, withStoredMemo: 1, withDetails: 2 });
});

// ---------- temp copy cleanup ----------

test("stale sweep removes only old spent-eval-XXXXXX directories", async () => {
  const { sweepStaleCopies } = await import("./eval/cli-support.mjs");
  const parent = tempDir("spent-eval-cli-stale-");
  const now = Date.now();
  const old = new Date(now - 2 * 60 * 60 * 1000);
  const make = (name, { dir = true, age = old } = {}) => {
    const p = path.join(parent, name);
    if (dir) {
      mkdirSync(p);
      writeFileSync(path.join(p, "spent.db"), "synthetic");
    } else {
      writeFileSync(p, "synthetic");
    }
    utimesSync(p, age, age);
    return p;
  };
  make("spent-eval-Ab12Cd");
  make("spent-eval-Fresh1", { age: new Date(now - 10 * 60 * 1000) });
  make("spent-eval-File01", { dir: false });
  make("spent-eval-cli-copy-Xy34Zw");
  make("other-Ab12Cd");
  // An old copy whose owner is still running (this process) is kept.
  const live = make("spent-eval-Live01");
  writeFileSync(path.join(live, "owner.pid"), String(process.pid));
  utimesSync(live, old, old);

  const removed = sweepStaleCopies(parent, { now });
  assert.deepEqual(removed, [path.join(parent, "spent-eval-Ab12Cd")]);
  assert.deepEqual(readdirSync(parent).sort(), [
    "other-Ab12Cd",
    "spent-eval-File01",
    "spent-eval-Fresh1",
    "spent-eval-Live01",
    "spent-eval-cli-copy-Xy34Zw",
  ]);
  assert.deepEqual(sweepStaleCopies(path.join(parent, "missing"), { now }), []);
});

test("the CLI sweeps stale copies at startup and reports them", async () => {
  mode = "ok";
  const out = tempDir("spent-eval-cli-out-");
  const copyParent = tempDir("spent-eval-cli-copy-");
  const stale = path.join(copyParent, "spent-eval-Old999");
  mkdirSync(stale);
  writeFileSync(path.join(stale, "spent.db"), "synthetic");
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  utimesSync(stale, old, old);
  const result = await runCli(["--variant", "V0", "--runs", "1", "--out", out], { copyParent });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(existsSync(stale), false);
  assert.match(result.stderr, /Removed a stale database copy: .*spent-eval-Old999/);
  assertSourceUntouchedAndCopyGone(result);
});

test("removeTempCopy retries, reports a leftover loudly and never throws", async () => {
  const { removeTempCopy } = await import("./eval/cli-support.mjs");
  const dir = tempDir("spent-eval-cli-rm-");
  const calls = [];
  const messages = [];
  const failing = (p, opts) => {
    calls.push([p, opts]);
    throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" });
  };
  assert.equal(removeTempCopy(dir, { rm: failing, log: (m) => messages.push(m) }), false);
  assert.deepEqual(calls, [[dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }]]);
  assert.match(messages.join("\n"), /could not delete/i);
  assert.ok(messages.join("\n").includes(dir), "the leftover path is printed");
  assert.equal(removeTempCopy(dir, { log: (m) => messages.push(m) }), true);
  assert.equal(existsSync(dir), false);
  assert.equal(removeTempCopy(dir), true, "a second call is a no-op");
});


test("gold v2 uses split-v2.json and leaves split.json untouched", async () => {
  mode = "ok";
  const out = tempDir("spent-eval-cli-out-");
  mkdirSync(path.join(out, "card-gold"), { recursive: true });
  writeFileSync(
    path.join(out, "card-gold", "sample.json"),
    JSON.stringify({ rows: Object.fromEntries(cardIds.slice(0, 4).map((id, i) => [id, { weight: 2 + i, stratum: "s0" }])) })
  );
  const v1 = await runCli(["--variant", "V0", "--runs", "1", "--out", out]);
  assert.equal(v1.code, 0, v1.stderr);
  const splitV1 = readFileSync(path.join(out, "split.json"), "utf8");
  assert.ok(!existsSync(path.join(out, "split-v2.json")));

  const v2 = await runCli(["--gold", "v2", "--variant", "V2", "--runs", "1", "--out", out]);
  assert.equal(v2.code, 0, v2.stderr);
  assertSourceUntouchedAndCopyGone(v2);
  assert.equal(readFileSync(path.join(out, "split.json"), "utf8"), splitV1);
  const splitV2 = readFileSync(path.join(out, "split-v2.json"), "utf8");
  const assigned = Object.keys(JSON.parse(splitV2).rows).map(Number);
  assert.equal(assigned.length, GOLD_COUNT + 4);
  for (const id of cardIds.slice(0, 4)) assert.ok(assigned.includes(id), `card row ${id} is in the v2 split`);

  const v2Dir = path.join(out, "runs", runDirs(out).find((d) => d.includes("V2")) ?? runDirs(out).at(-1));
  const rows = readFileSync(path.join(v2Dir, "rows.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const cardRows = rows.filter((r) => cardIds.includes(r.rowId));
  assert.ok(cardRows.length > 0);
  assert.ok(cardRows.every((r) => r.source === "card" && r.weight >= 2));
  assert.ok(rows.filter((r) => !cardIds.includes(r.rowId)).every((r) => r.source === "bank" && r.weight === 1));
  const prompts = readFileSync(path.join(v2Dir, "prompts.jsonl"), "utf8");
  assert.match(prompts, /Synthetic Card Shop \d\\" \| \d+\.00 ILS \(purchase\) \| card: /);

  // A second v2 run reuses the v2 split.
  const again = await runCli(["--gold", "v2", "--variant", "V0", "--runs", "1", "--out", out]);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(readFileSync(path.join(out, "split-v2.json"), "utf8"), splitV2);
  assert.equal(readFileSync(path.join(out, "split.json"), "utf8"), splitV1);
});

// ---------- eval:replay ----------

const REPLAY_CLI = path.join(repoRoot, "scripts", "eval-replay.mjs");

function runReplayCli(args, { copyParent = tempDir("spent-eval-cli-copy-") } = {}) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ["--conditions", "react-server", "--experimental-transform-types", REPLAY_CLI, "--db", SOURCE_DB, "--tmp-dir", copyParent, ...args],
      { cwd: repoRoot, env: { ...process.env, SPENT_DATA_DIR: srcDir }, timeout: 120_000 },
      (error, stdout, stderr) => resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr, copyParent })
    );
  });
}

test("eval:replay writes rows, report and a read-only view, and leaves the source untouched", async () => {
  mode = "ok";
  const out = tempDir("spent-eval-cli-out-");
  const result = await runReplayCli(["--gold", "v1", "--variant", "V0", "--policy", "global:4", "--out", out]);
  assert.equal(result.code, 0, result.stderr);
  assertSourceUntouchedAndCopyGone(result);
  // The console carries counts and KPIs, never descriptions.
  assert.doesNotMatch(result.stdout + result.stderr, /Synthetic/);

  const [runId] = readdirSync(path.join(out, "replays"));
  const dir = path.join(out, "replays", runId);
  assert.deepEqual(readdirSync(dir).sort(), ["report.json", "report.md", "rows.jsonl", "view.html"]);
  const rows = readFileSync(path.join(dir, "rows.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(rows.length > GOLD_COUNT, "non-gold rows are replayed too");
  assert.equal(rows.filter((r) => r.gold).length, GOLD_COUNT);
  assert.ok(rows.every((r) => r.repeat === 1 && /^\d{4}-\d{2} /.test(r.batch)));
  assert.ok(rows.some((r) => r.route === "ai"));

  const report = readJson(path.join(dir, "report.json"));
  assert.equal(report.meta.policy, "global t=4");
  assert.equal(report.meta.goldRows, GOLD_COUNT);
  const all = report.repeats[0].scopes.all;
  assert.ok(Number.isFinite(all.balanced.cost));
  assert.deepEqual(Object.keys(all.costByLambda), ["3", "10", "30"]);
  const md = readFileSync(path.join(dir, "report.md"), "utf8");
  for (const heading of ["## KPIs", "## Deciding step", "## Reviews per month", "## Silent errors and review writes", "## Notes"]) {
    assert.ok(md.includes(heading), heading);
  }
  assert.match(md, /Leumi file details/);
  const view = readFileSync(path.join(dir, "view.html"), "utf8");
  assert.match(view, /Synthetic Market A/);
  assert.match(view, /Content-Security-Policy/);
});

test("eval:replay refuses an output folder git tracks", async () => {
  const out = path.join(repoRoot, "scripts", "eval-replay-should-not-exist");
  const result = await runReplayCli(["--gold", "v1", "--variant", "V0", "--policy", "global:4", "--out", out]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /git-ignored/);
  assert.equal(existsSync(out), false);
});

test("eval:replay policies: global:<t> and the per-category policy stored in sweep.json", async () => {
  const { parsePolicySpec, policyFromSweep } = await import("./eval/cli-support.mjs");
  assert.deepEqual(parsePolicySpec("global:4"), { kind: "global", t: 4 });
  assert.deepEqual(parsePolicySpec("per-class:20261220-000000-V0"), { kind: "per-class", runId: "20261220-000000-V0" });
  for (const bad of [undefined, "global:8", "global:x", "class:1"]) assert.throws(() => parsePolicySpec(bad));

  const sweep = {
    variants: {
      "V0@run-a": { variant: "V0@run-a", variantId: "V0", runId: "run-a", perClass: { m: 5, global: 4, byClass: { Groceries: 3 } } },
      "V1@run-a": { variant: "V1@run-a", variantId: "V1", runId: "run-a", perClass: { m: null, global: 5, byClass: { Groceries: 5 } } },
      "V1@run-b": { variant: "V1@run-b", variantId: "V1", runId: "run-b", perClass: { m: 2, global: 3, byClass: {} } },
      "V2@run-a": { variant: "V2@run-a", variantId: "V2", runId: "run-a", perClass: null },
    },
  };
  assert.deepEqual(policyFromSweep(sweep, "V0", "run-a"), { global: 4, byClass: { Groceries: 3 }, m: 5 });
  // m = Infinity is written as null; the sweep's own run wins.
  assert.deepEqual(policyFromSweep(sweep, "V1", "run-a"), { global: 5, byClass: { Groceries: 5 }, m: Infinity });
  assert.throws(() => policyFromSweep(sweep, "V2", "run-a"), /--per-class/);
  assert.throws(() => policyFromSweep(sweep, "V1", "run-c"), /several/);
});

// ---------- error output and missing card exclusions ----------

test("safeAIError passes only the exact known provider messages", async () => {
  const { safeAIError } = await import("./eval/cli-support.mjs");
  for (const message of [
    "Ollama request failed: 500",
    "fetch failed",
    "Claude declined to categorize this batch.",
    "OpenAI declined to categorize this batch.",
  ]) {
    assert.equal(safeAIError(new Error(message)), message);
  }
  for (const message of [
    "Synthetic Merchant 12 declined to categorize this batch.",
    "Parse error near Synthetic Merchant: Claude declined to categorize this batch.",
    "Ollama request failed: 500 Synthetic Merchant",
  ]) {
    assert.equal(safeAIError(new Error(message)), "AI call failed (Error)");
  }
  const coded = Object.assign(new TypeError("Synthetic detail"), { code: "ECONNRESET" });
  assert.equal(safeAIError(coded), "AI call failed (TypeError ECONNRESET)");
});

test("topLevelErrorMessage prints name and message, the stack only in debug mode", async () => {
  const { topLevelErrorMessage, UsageError } = await import("./eval/cli-support.mjs");
  assert.equal(topLevelErrorMessage(new UsageError("Bad flag"), {}), "Bad flag");
  const error = new TypeError("Synthetic failure");
  assert.equal(topLevelErrorMessage(error, {}), "TypeError: Synthetic failure");
  assert.equal(topLevelErrorMessage(error, { SPENT_EVAL_DEBUG: "0" }), "TypeError: Synthetic failure");
  assert.equal(topLevelErrorMessage(error, { SPENT_EVAL_DEBUG: "1" }), error.stack);
  assert.equal(topLevelErrorMessage("plain", {}), "Error: plain");
});

test("--gold v2 without card exclusions warns and still runs (eval:categorization and eval:replay)", async () => {
  mode = "ok";
  const out = tempDir("spent-eval-cli-out-");
  mkdirSync(path.join(out, "card-gold"), { recursive: true });
  writeFileSync(
    path.join(out, "card-gold", "sample.json"),
    JSON.stringify({ rows: Object.fromEntries([cardIds[0], cardIds[2]].map((id) => [id, { weight: 2, stratum: "s" }])) })
  );
  const warning = /WARNING: no card exclusions file \(.*card-gold[\\/]exclusions\.json\)/;

  const run = await runCli(["--gold", "v2", "--variant", "V0", "--runs", "1", "--out", out]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stderr, warning);
  assertSourceUntouchedAndCopyGone(run);

  const replay = await runReplayCli(["--gold", "v2", "--variant", "V0", "--policy", "global:4", "--out", out]);
  assert.equal(replay.code, 0, replay.stderr);
  assert.match(replay.stderr, warning);
  assertSourceUntouchedAndCopyGone(replay);

  // With the file present there is no warning.
  writeFileSync(path.join(out, "card-gold", "exclusions.json"), JSON.stringify({ ids: [] }));
  const quiet = await runReplayCli(["--gold", "v2", "--variant", "V0", "--policy", "global:4", "--out", out]);
  assert.equal(quiet.code, 0, quiet.stderr);
  assert.doesNotMatch(quiet.stderr, warning);
});
