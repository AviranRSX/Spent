// End-to-end test of `npm run eval:categorization`: the CLI runs as a child
// process against a synthetic source database in a temp dir and a fake Ollama
// HTTP server on a random port. Nothing here reads data/ or transactions/.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { registerHooks } from "node:module";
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

function firstCategory(prompt) {
  const block = prompt.split("Categories (use ONLY these names):\n")[1] ?? "";
  for (const line of block.split("\n")) {
    const m = line.match(/^\s*- (.+?)(?: - .*)?$/);
    if (m) return m[1];
  }
  return "Unknown";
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
          models: [{ name: MODEL, model: MODEL, size, size_vram: mode === "offload" ? 400 : size }],
        })
      );
      return;
    }
    if (req.method === "POST" && req.url === "/api/chat") {
      chatCalls += 1;
      const request = JSON.parse(body);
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
          prompt_eval_count: mode === "truncate" ? request.options.num_ctx : 900,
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
    insertTxn.run(
      ws,
      day,
      day,
      amount,
      amount,
      description,
      provider,
      syncRun,
      `eval-cli-hash-${n}`,
      amount > 0 ? "income" : "expense",
      cats[category]
    );
  };
  for (let i = 0; i < 4; i++) add("Synthetic Market A", -50 - i, "Groceries");
  for (let i = 0; i < 3; i++) add("Synthetic Market B", -40 - i, "Groceries");
  for (let i = 0; i < 3; i++) add("Synthetic Diner", -80 - i, "Restaurants");
  for (let i = 0; i < 2; i++) add("Synthetic Bistro", -70 - i, "Restaurants");
  for (let i = 0; i < 4; i++) add("Synthetic Power Co", -200 - i, "Utilities", "leumi_bank_account");
  for (let i = 0; i < 4; i++) add("Synthetic Employer Pay", 9000 + i, "Salary");
  // Out of the gold set: after --until.
  add("Synthetic Market A", -55, "Groceries", "hapoalim_bank_account", "2026-12-15");

  setGlobalSetting("ai_provider", "ollama");
  setGlobalSetting("ai_ollama_url", ollamaUrl);
  setGlobalSetting("ai_ollama_model", MODEL);
  return 20;
}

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

function runCli(args) {
  const copyParent = tempDir("spent-eval-cli-copy-");
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [
        "--conditions",
        "react-server",
        "--experimental-transform-types",
        CLI,
        "--db",
        SOURCE_DB,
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

  const report = readFileSync(path.join(runDir, "report.md"), "utf8");
  assert.match(report, /Expected cost/);
  assert.match(report, /Brier/);

  const meta = readJson(path.join(runDir, "meta.json"));
  assert.equal(meta.model, MODEL);
  assert.equal(meta.provider, "ollama");
  assert.equal(meta.gold.total, GOLD_COUNT);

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

test("truncation stops the variant and exits non-zero", async () => {
  mode = "truncate";
  const before = chatCalls;
  const out = tempDir("spent-eval-cli-out-");
  const result = await runCli(["--variant", "V0", "--runs", "2", "--batch-size", "5", "--out", out]);
  mode = "ok";
  assert.notEqual(result.code, 0);
  assertSourceUntouchedAndCopyGone(result);
  assert.equal(chatCalls - before, 1, "no call after the first truncated one");
  const runDir = path.join(out, "runs", runDirs(out)[0]);
  const meta = readJson(path.join(runDir, "meta.json"));
  assert.deepEqual(meta.truncation, [{ variant: "V0", message: "truncated at num_ctx 8192, raise --num-ctx" }]);
  assert.match(readFileSync(path.join(runDir, "report.md"), "utf8"), /truncated at num_ctx 8192/);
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
