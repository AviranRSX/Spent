// Helpers for scripts/eval-categorization.mjs: argument parsing, the output and
// temp-folder guards, the read-only database copy, run ids and report.md.
// Plain JS with no src/ imports, so it loads before the loader hooks exist.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import Database from "better-sqlite3";

export class UsageError extends Error {}

const DEFAULTS = {
  baseline: "V0",
  gold: "v1",
  halves: "tune",
  runs: "3",
  "batch-size": "50",
  "num-ctx": "8192",
  workspace: "Personal",
  until: "2026-11-29",
  "min-free-ram-mb": "8192",
  "vram-fraction": "0.95",
};

function positiveInt(name, value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new UsageError(`--${name} must be a positive integer`);
  return n;
}

function nonNegativeInt(name, value) {
  const n = /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(n)) throw new UsageError(`--${name} must be a non-negative integer`);
  return n;
}

/**
 * The data paths every eval script shares: `--out` (default
 * `<SPENT_DATA_DIR or ./data>/eval`), `--db` (default `<data dir>/spent.db`)
 * and `--tmp-dir` (default the OS temp dir), resolved to absolute paths.
 */
export function resolveDataPaths(values, env = process.env) {
  const dataDir = env.SPENT_DATA_DIR ? path.resolve(env.SPENT_DATA_DIR) : path.resolve("data");
  return {
    out: path.resolve(values.out ?? path.join(dataDir, "eval")),
    db: path.resolve(values.db ?? path.join(dataDir, "spent.db")),
    tmpDir: path.resolve(values["tmp-dir"] ?? os.tmpdir()),
  };
}

export function parseCliArgs(argv, env = process.env) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        variant: { type: "string", multiple: true },
        gold: { type: "string" },
        baseline: { type: "string" },
        halves: { type: "string" },
        runs: { type: "string" },
        "batch-size": { type: "string" },
        "num-ctx": { type: "string" },
        k: { type: "string" },
        "leumi-file": { type: "string" },
        workspace: { type: "string" },
        until: { type: "string" },
        provider: { type: "string" },
        model: { type: "string" },
        "ollama-url": { type: "string" },
        "exclude-file": { type: "string" },
        "conventions-file": { type: "string" },
        out: { type: "string" },
        db: { type: "string" },
        "tmp-dir": { type: "string" },
        "min-free-ram-mb": { type: "string" },
        "vram-fraction": { type: "string" },
        resplit: { type: "boolean" },
        "check-conventions": { type: "boolean" },
      },
      strict: true,
    });
  } catch (error) {
    throw new UsageError(error.message);
  }
  const v = { ...DEFAULTS, ...parsed.values };
  const { out, db, tmpDir } = resolveDataPaths(v, env);
  const halves = v.halves.split(",").map((h) => h.trim());
  if (halves.length === 0 || halves.some((h) => h !== "tune" && h !== "test")) {
    throw new UsageError("--halves must be tune, test or tune,test");
  }
  if (v.gold !== "v1" && v.gold !== "v2") throw new UsageError("--gold must be v1 or v2");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v.until)) throw new UsageError("--until must be YYYY-MM-DD");
  const vramFraction = Number(v["vram-fraction"]);
  const minFreeRamMb = Number(v["min-free-ram-mb"]);
  if (!Number.isFinite(vramFraction) || !Number.isFinite(minFreeRamMb)) {
    throw new UsageError("--vram-fraction and --min-free-ram-mb must be numbers");
  }
  const baseline = v.baseline;
  // The baseline always runs first so later comparisons have their pair.
  const variants = [...new Set([baseline, ...(v.variant ?? [])])];
  return {
    variants,
    baseline,
    gold: v.gold,
    halves: [...new Set(halves)],
    runs: positiveInt("runs", v.runs),
    batchSize: positiveInt("batch-size", v["batch-size"]),
    numCtx: positiveInt("num-ctx", v["num-ctx"]),
    k: v.k === undefined ? null : nonNegativeInt("k", v.k),
    leumiFile: v["leumi-file"] ? path.resolve(v["leumi-file"]) : null,
    workspace: v.workspace,
    until: v.until,
    provider: v.provider ?? null,
    model: v.model ?? null,
    ollamaUrl: v["ollama-url"] ?? null,
    out,
    excludeFile: path.resolve(v["exclude-file"] ?? path.join(out, "gold-exclusions.json")),
    cardSampleFile: path.join(out, "card-gold", "sample.json"),
    cardExcludeFile: path.join(out, "card-gold", "exclusions.json"),
    tripCategoriesFile: path.join(out, "card-gold", "trip-categories.json"),
    conventionsFile: path.resolve(
      v["conventions-file"] ?? path.join(out, v.gold === "v2" ? "conventions-v2.json" : "conventions.json")
    ),
    db,
    tmpDir,
    limits: { vramFraction, minFreeRamMb },
    resplit: Boolean(v.resplit),
    checkConventions: Boolean(v["check-conventions"]),
  };
}

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** True when `out` is under the OS temp dir, git-ignored, or outside any git work tree. */
export function outIsSafe(out) {
  if (isInside(os.tmpdir(), out)) return true;
  let ancestor = out;
  while (!fs.existsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  const result = spawnSync("git", ["-C", ancestor, "check-ignore", "-q", out], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.status === 0) return true;
  return result.status === 128 && /not a git repository/i.test(result.stderr ?? "");
}

export function assertTmpDirOutsideRepo(tmpDir, repoRoot) {
  if (isInside(repoRoot, tmpDir)) {
    throw new UsageError(`--tmp-dir must be outside the repository: ${tmpDir}`);
  }
}

/**
 * Copies the source database into a fresh temp dir without writing to it or
 * creating files beside it. Returns the temp dir, which holds spent.db.
 * - No -wal and no -shm: no connection has WAL content; a byte copy is complete.
 * - A -wal but no -shm: a writer crashed. spent.db and spent.db-wal are copied
 *   and SQLite recovers the WAL in the copy; the source is never opened.
 * - A -shm: a live connection. A read-only handle runs VACUUM INTO; the
 *   files it needs already exist.
 */
export function copyDatabaseReadOnly(source, tmpParent) {
  if (!fs.existsSync(source)) throw new UsageError(`Database not found: ${source}`);
  fs.mkdirSync(tmpParent, { recursive: true });
  const dir = fs.mkdtempSync(path.join(tmpParent, COPY_PREFIX));
  const target = path.join(dir, "spent.db");
  try {
    // Lets a later stale sweep tell a running benchmark's copy from a leftover.
    fs.writeFileSync(path.join(dir, OWNER_FILE), String(process.pid));
    if (fs.existsSync(`${source}-shm`)) {
      const db = new Database(source, { readonly: true, fileMustExist: true });
      try {
        db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`);
      } finally {
        db.close();
      }
    } else {
      fs.copyFileSync(source, target);
      if (fs.existsSync(`${source}-wal`)) fs.copyFileSync(`${source}-wal`, `${target}-wal`);
    }
    // Opening the copy read-write replays a copied WAL there.
    const copy = new Database(target);
    try {
      const check = copy.pragma("quick_check", { simple: true });
      if (check !== "ok") throw new Error(`database copy failed its integrity check: ${check}`);
    } finally {
      copy.close();
    }
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  return dir;
}

const COPY_PREFIX = "spent-eval-";
// fs.mkdtempSync appends six characters to the prefix.
const COPY_NAME = /^spent-eval-[A-Za-z0-9]{6}$/;
/** The replay engine's own copies (src/server/eval/replay.ts), which also hold owner.pid. */
export const REPLAY_COPY_NAME = /^spent-replay-[A-Za-z0-9]{6}$/;
const OWNER_FILE = "owner.pid";
const STALE_AFTER_MS = 60 * 60 * 1000;

function ownerAlive(dir) {
  let pid;
  try {
    pid = Number(fs.readFileSync(path.join(dir, OWNER_FILE), "utf8").trim());
  } catch {
    return false;
  }
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

/**
 * Deletes the temp database copy. Retries (Windows keeps a file busy for a
 * moment after close), never throws, and prints the leftover path when the
 * copy cannot be removed: it holds real data in plaintext. Returns true when
 * the folder is gone.
 */
export function removeTempCopy(dir, { rm = fs.rmSync, log = (m) => console.error(m) } = {}) {
  try {
    rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    return true;
  } catch (error) {
    try {
      log(
        `WARNING: could not delete the temporary database copy ${dir} (${error?.code ?? error?.message ?? error}). It holds real data in plaintext: delete it by hand.`
      );
    } catch {
      // Logging must not break cleanup.
    }
    return false;
  }
}

/**
 * The replay CLI's exit and signal cleanup. A signal ends the process without
 * running `runReplay`'s finally, so `abortReplay` (`abortActiveReplay` from
 * src/server/eval/replay.ts, once loaded) closes the running replay's copy and
 * deletes it, and hands back the connection it replaced (the outer copy's).
 * Both connections are closed before the outer copy folder is deleted: on
 * Windows an open connection keeps the file busy. Synchronous, idempotent,
 * never throws. Returns true when every copy is gone.
 */
export function closeAndRemoveCopies({ abortReplay = null, copyDir = null } = {}) {
  let ok = true;
  let previous;
  try {
    const aborted = abortReplay?.() ?? null;
    previous = aborted?.previous;
    if (aborted && !aborted.removed) ok = false;
  } catch {
    ok = false;
  }
  for (const db of [globalThis._db, previous]) {
    try {
      db?.close();
    } catch {
      // Closing twice or after an error is fine.
    }
  }
  globalThis._db = undefined;
  if (copyDir && !removeTempCopy(copyDir)) ok = false;
  return ok;
}

/**
 * Removes leftover database copies under `parent` from benchmark runs that
 * were killed hard: only directories named like a copy (spent-eval- plus six
 * characters), last modified more than an hour ago, whose owner process is not
 * running. Returns the removed paths.
 */
export function sweepStaleCopies(
  parent,
  { now = Date.now(), maxAgeMs = STALE_AFTER_MS, rm = fs.rmSync, pattern = COPY_NAME } = {}
) {
  let names;
  try {
    names = fs.readdirSync(parent);
  } catch {
    return [];
  }
  const removed = [];
  for (const name of names.sort()) {
    if (!pattern.test(name)) continue;
    const dir = path.join(parent, name);
    try {
      const stat = fs.lstatSync(dir);
      if (!stat.isDirectory() || now - stat.mtimeMs <= maxAgeMs || ownerAlive(dir)) continue;
      rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      removed.push(dir);
    } catch {
      // Busy or gone: leave it for the next run.
    }
  }
  return removed;
}

export function gitCommit(repoRoot) {
  const result = spawnSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], {
    encoding: "utf8",
    windowsHide: true,
  });
  return result.status === 0 ? result.stdout.trim() : null;
}

/** `YYYYMMDD-HHMMSS-<variant ids>` in UTC; an existing folder gets -2, -3, ... */
export function makeRunDir(runsRoot, variants, now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  const suffix = variants.join("_").replace(/[^A-Za-z0-9_]+/g, "-").slice(0, 40);
  const base = `${stamp}-${suffix}`;
  fs.mkdirSync(runsRoot, { recursive: true });
  for (let n = 1; ; n++) {
    const id = n === 1 ? base : `${base}-${n}`;
    const dir = path.join(runsRoot, id);
    try {
      fs.mkdirSync(dir);
      return { id, dir };
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
}

export function readJsonIfExists(file) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : undefined;
}

/** Ids of an exclusion file: `{ "ids": number[] }` or a bare array; a missing file is none. */
export function readExclusionIds(file) {
  const raw = readJsonIfExists(file);
  return { ids: Array.isArray(raw) ? raw : (raw?.ids ?? []), missing: raw === undefined };
}

/**
 * The warning printed when --gold v2 finds no card exclusions file. It stays
 * non-fatal (synthetic tests have none), but a real run without it would
 * score the excluded trip's card rows, so it must not pass silently.
 */
export function missingCardExclusionsWarning(file) {
  return `WARNING: no card exclusions file (${file}): no card rows are excluded. Run npm run eval:exclusions first.`;
}

// A provider error's message can quote the model's answer, which can quote a
// description, so only these exact messages are printed as they are.
const SAFE_AI_ERROR =
  /^(?:Ollama request failed: \d+|fetch failed|(?:Claude|OpenAI) declined to categorize this batch\.)$/;

/** A provider error as safe text: an exact known message, or only its name and code. */
export function safeAIError(error) {
  const message = String(error?.message ?? "");
  if (SAFE_AI_ERROR.test(message)) return message;
  return `AI call failed (${error?.name ?? "Error"}${error?.code ? ` ${error.code}` : ""})`;
}

/**
 * What a CLI prints for an error that ends it: a usage error's message, else
 * the error's name and message. The stack (which can carry more context) only
 * with SPENT_EVAL_DEBUG=1.
 */
export function topLevelErrorMessage(error, env = process.env) {
  if (error instanceof UsageError) return error.message;
  if (env.SPENT_EVAL_DEBUG === "1" && error instanceof Error && error.stack) return error.stack;
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return `Error: ${String(error)}`;
}

/**
 * The card gold sample, `{ "rows": { "<rowId>": { "weight", "stratum", ... } } }`.
 * Extra fields are ignored. Returns the ids and a Map id -> { weight, stratum }.
 */
export function readCardSample(file) {
  const raw = readJsonIfExists(file);
  if (raw === undefined) throw new UsageError(`--gold v2 needs the card sample: ${file} not found`);
  if (!raw || typeof raw.rows !== "object" || Array.isArray(raw.rows)) {
    throw new UsageError(`${file}: expected an object with a "rows" map keyed by row id`);
  }
  const meta = new Map();
  for (const [key, row] of Object.entries(raw.rows)) {
    const id = Number(key);
    if (!Number.isSafeInteger(id) || id < 1) throw new UsageError(`${file}: row id ${key} is not a positive integer`);
    const weight = row?.weight;
    if (typeof weight !== "number" || !Number.isFinite(weight) || weight <= 0) {
      throw new UsageError(`${file}: row ${key} needs a positive numeric weight`);
    }
    meta.set(id, { weight, stratum: row.stratum == null ? null : String(row.stratum) });
  }
  return { ids: [...meta.keys()], meta };
}

/**
 * Trip version overrides, `{ "<tripVersionId>": <everydayId> }`, as a Map of
 * category ids. A missing file is no overrides.
 */
export function readTripCategoryOverrides(file) {
  const raw = readJsonIfExists(file);
  const overrides = new Map();
  if (raw === undefined) return overrides;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new UsageError(`${file}: expected an object mapping trip version id to everyday id`);
  }
  for (const [key, value] of Object.entries(raw)) {
    const id = Number(key);
    if (!Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(value) || value < 1) {
      throw new UsageError(`${file}: ${key} -> ${JSON.stringify(value)} needs a positive integer id on both sides`);
    }
    overrides.set(id, value);
  }
  return overrides;
}

// ---------- eval-replay ----------

const REPLAY_DEFAULTS = {
  gold: "v2",
  runs: "1",
  workspace: "Personal",
  until: "2026-11-29",
};

/** `global:<t>` (t in 0..7) or `per-class:<sweep run id>`. */
export function parsePolicySpec(spec) {
  const match = /^(global|per-class):(.+)$/.exec(spec ?? "");
  if (!match) throw new UsageError("--policy must be global:<t> or per-class:<sweep-run-id>");
  if (match[1] === "global") {
    const t = /^\d$/.test(match[2]) ? Number(match[2]) : NaN;
    if (!(t >= 0 && t <= 7)) throw new UsageError("--policy global:<t> needs t from 0 to 7");
    return { kind: "global", t };
  }
  return { kind: "per-class", runId: match[2] };
}

export function parseReplayArgs(argv, env = process.env) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        variant: { type: "string" },
        policy: { type: "string" },
        gold: { type: "string" },
        runs: { type: "string" },
        k: { type: "string" },
        workspace: { type: "string" },
        until: { type: "string" },
        provider: { type: "string" },
        model: { type: "string" },
        "ollama-url": { type: "string" },
        "exclude-file": { type: "string" },
        "conventions-file": { type: "string" },
        out: { type: "string" },
        db: { type: "string" },
        "tmp-dir": { type: "string" },
      },
      strict: true,
    });
  } catch (error) {
    throw new UsageError(error.message);
  }
  const v = { ...REPLAY_DEFAULTS, ...parsed.values };
  if (!v.variant) throw new UsageError("--variant is required (for example --variant V1+V4)");
  const policy = parsePolicySpec(v.policy);
  const { out, db, tmpDir } = resolveDataPaths(v, env);
  if (v.gold !== "v1" && v.gold !== "v2") throw new UsageError("--gold must be v1 or v2");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v.until)) throw new UsageError("--until must be YYYY-MM-DD");
  return {
    variant: v.variant,
    policy,
    gold: v.gold,
    runs: positiveInt("runs", v.runs),
    k: v.k === undefined ? null : nonNegativeInt("k", v.k),
    workspace: v.workspace,
    until: v.until,
    provider: v.provider ?? null,
    model: v.model ?? null,
    ollamaUrl: v["ollama-url"] ?? null,
    out,
    excludeFile: path.resolve(v["exclude-file"] ?? path.join(out, "gold-exclusions.json")),
    cardSampleFile: path.join(out, "card-gold", "sample.json"),
    cardExcludeFile: path.join(out, "card-gold", "exclusions.json"),
    tripCategoriesFile: path.join(out, "card-gold", "trip-categories.json"),
    splitFile: path.join(out, v.gold === "v2" ? "split-v2.json" : "split.json"),
    conventionsFile: path.resolve(
      v["conventions-file"] ?? path.join(out, v.gold === "v2" ? "conventions-v2.json" : "conventions.json")
    ),
    db,
    tmpDir,
  };
}

/**
 * The per-category policy `eval:sweep --per-class` fitted for `variantId`, read
 * from that sweep's sweep.json (`variants[<entry>].perClass`). An entry of the
 * sweep's own run wins when the variant appears in several runs. JSON writes
 * m = Infinity as null.
 */
export function policyFromSweep(sweep, variantId, runId) {
  const entries = Object.values(sweep?.variants ?? {}).filter((v) => v?.variantId === variantId && v.perClass);
  if (entries.length === 0) {
    throw new UsageError(`Sweep ${runId} has no per-category policy for ${variantId}: run eval:sweep with --per-class`);
  }
  const own = entries.filter((v) => v.runId === runId);
  const pick = own.length === 1 ? own : entries;
  if (pick.length > 1) {
    throw new UsageError(`Sweep ${runId} has several per-category policies for ${variantId}: ${pick.map((v) => v.variant).join(", ")}`);
  }
  const p = pick[0].perClass;
  const level = (t) => Number.isInteger(t) && t >= 0 && t <= 7;
  if (!level(p.global) || Object.values(p.byClass ?? {}).some((t) => !level(t))) {
    throw new UsageError(`Sweep ${runId}: the per-category policy for ${variantId} has a threshold outside 0..7`);
  }
  return { global: p.global, byClass: { ...(p.byClass ?? {}) }, m: p.m === null ? Infinity : p.m };
}

// ---------- report.md ----------

const T = 4;
const LAMBDA = 10;

const fmt = (x, digits = 3) => (Number.isFinite(x) ? x.toFixed(digits) : "n/a");
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

function stats(values) {
  return { mean: mean(values), min: Math.min(...values), max: Math.max(...values) };
}

function configKey(config) {
  return JSON.stringify(config ?? null);
}

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Leumi gold rows, those with a non-empty stored memo, and those with matched file details. */
export function leumiGoldCounts(rows) {
  const leumi = rows.filter((r) => r.provider === "leumi_bank_account");
  const filled = (v) => typeof v === "string" && v.trim() !== "";
  return {
    rows: leumi.length,
    withStoredMemo: leumi.filter((r) => filled(r.memo)).length,
    withDetails: leumi.filter((r) => filled(r.details)).length,
  };
}

// The label a row is scored on (a trip version maps to its everyday category);
// rows written before goldScored existed use the stored gold.
const scoredGold = (r) => r.goldScored ?? r.gold;

/** Unweighted accuracy per scored gold category, pooled over repeats, sorted by name. */
function perCategory(rows) {
  const by = new Map();
  for (const r of rows) {
    const gold = scoredGold(r);
    const e = by.get(gold) ?? { category: gold, rows: 0, correct: 0 };
    e.rows += 1;
    if (!r.invalid && r.predicted !== null && r.correct) e.correct += 1;
    by.set(gold, e);
  }
  return [...by.values()]
    .sort((a, b) => cmp(a.category, b.category))
    .map((e) => ({ ...e, accuracy: e.correct / e.rows }));
}

/** The `limit` most frequent scored gold -> predicted errors, pooled over repeats. */
function confusionPairs(rows, limit = 10) {
  const by = new Map();
  for (const r of rows) {
    const invalid = r.invalid || r.predicted === null;
    if (!invalid && r.correct) continue;
    const predicted = r.predicted === null ? "(no answer)" : invalid ? `${r.predicted} (not in list)` : r.predicted;
    const gold = scoredGold(r);
    const key = JSON.stringify([gold, predicted]);
    const e = by.get(key) ?? { gold, predicted, count: 0 };
    e.count += 1;
    by.set(key, e);
  }
  return [...by.values()]
    .sort((a, b) => b.count - a.count || cmp(a.gold, b.gold) || cmp(a.predicted, b.predicted))
    .slice(0, limit);
}

/**
 * Peak VRAM, minimum free RAM and offload status per (variant, config) from
 * the sampler's samples whose measurement started inside one of that pair's
 * attempt windows ({variant, config, from, to}, ISO strings). Samples between
 * attempts (idle, other variants) are not counted.
 */
export function summarizeResources(samples, windows) {
  const out = new Map();
  for (const w of windows) {
    const key = `${w.variant}|${configKey(w.config)}`;
    if (!out.has(key)) {
      out.set(key, { variant: w.variant, config: w.config, samples: 0, peakVramMb: null, vramTotalMb: null, minFreeRamMb: null, offload: new Set() });
    }
    const e = out.get(key);
    for (const sample of samples) {
      if (sample.measuredAt < w.from || sample.measuredAt > w.to) continue;
      e.samples += 1;
      if (sample.vramUsedMb != null) e.peakVramMb = Math.max(e.peakVramMb ?? 0, sample.vramUsedMb);
      if (sample.vramTotalMb != null) e.vramTotalMb = sample.vramTotalMb;
      if (sample.freeRamMb != null) e.minFreeRamMb = Math.min(e.minFreeRamMb ?? Infinity, sample.freeRamMb);
      e.offload.add(sample.offloaded ?? null);
    }
  }
  return [...out.values()].map(({ offload, ...e }) => ({
    ...e,
    offloaded: offload.has(true) ? "yes" : offload.has(false) ? "no" : "unknown",
  }));
}

/**
 * KPIs at t = 4, lambda = 10 per variant and half over the decision rows,
 * with mean, min and max over repeats. Expected cost and Brier use
 * category-balanced weights; the rest are unweighted. Token and time per row
 * count each (variant, repeat, batch) once.
 */
export function computeKpis({ meta, decisionRows, allRows, variants, halves, metrics, samples = [], windows = [] }) {
  const { summarize, balancedWeights } = metrics;
  const out = { runId: meta.runId, t: T, lambda: LAMBDA, variants: {}, resources: summarizeResources(samples, windows) };
  for (const variant of variants) {
    const rows = decisionRows.filter((r) => r.variant === variant);
    const entry = { status: meta.variantStatus[variant] ?? "not run", halves: {} };
    entry.configs = [...new Set(rows.map((r) => configKey(r.config)))].map((k) => JSON.parse(k));
    if (entry.status === "ok") {
      for (const half of halves) {
        const byRepeat = new Map();
        for (const r of rows) {
          if (r.half !== half) continue;
          if (!byRepeat.has(r.repeat)) byRepeat.set(r.repeat, []);
          byRepeat.get(r.repeat).push(r);
        }
        if (byRepeat.size === 0) continue;
        const k = { expectedCost: [], brier: [], cost: [], accuracy: [], reviewRate: [], silentErrorRate: [], invalid: [] };
        let n = 0;
        for (const repeatRows of byRepeat.values()) {
          n = repeatRows.length;
          const balanced = summarize(repeatRows, { t: T, lambda: LAMBDA, weights: balancedWeights(repeatRows) });
          const flat = summarize(repeatRows, { t: T, lambda: LAMBDA, weights: repeatRows.map(() => 1 / repeatRows.length) });
          k.expectedCost.push(balanced.cost);
          k.brier.push(balanced.brier);
          k.cost.push(flat.cost);
          k.accuracy.push(flat.accuracy);
          k.reviewRate.push(flat.reviewRate);
          k.silentErrorRate.push(flat.silentErrorRate);
          k.invalid.push(repeatRows.filter((r) => r.invalid || r.predicted === null).length);
        }
        entry.halves[half] = { rows: n, repeats: byRepeat.size };
        for (const [name, values] of Object.entries(k)) entry.halves[half][name] = stats(values);
        const halfRows = [...byRepeat.values()].flat();
        entry.halves[half].perCategory = perCategory(halfRows);
        entry.halves[half].confusion = confusionPairs(halfRows);
      }
    }
    // Tokens and time are per batch: count each batch once. Tokens divide by
    // the rows of batches whose count is known.
    const batches = new Map();
    for (const r of rows) {
      const key = `${r.repeat}|${r.batchIndex}`;
      const b = batches.get(key) ?? { row: r, size: 0 };
      b.size += 1;
      batches.set(key, b);
    }
    let tokens = 0;
    let tokenRows = 0;
    let ms = 0;
    for (const { row: r, size } of batches.values()) {
      if (r.promptTokens != null) {
        tokens += r.promptTokens;
        tokenRows += size;
      }
      ms += r.durationMs;
    }
    const all = allRows.filter((r) => r.variant === variant);
    entry.promptTokensPerRow = tokenRows ? tokens / tokenRows : null;
    entry.wallMsPerRow = rows.length ? ms / rows.length : null;
    entry.truncatedRows = all.filter((r) => r.truncated).length;
    entry.resourceLimitedRows = all.filter((r) => r.resourceLimited).length;
    out.variants[variant] = entry;
  }
  return out;
}

function cell(s, digits = 3) {
  if (s.min === s.max) return fmt(s.mean, digits);
  return `${fmt(s.mean, digits)} (${fmt(s.min, digits)} to ${fmt(s.max, digits)})`;
}

export function renderReport({ meta, kpis, halves }) {
  const lines = [
    `# Categorization benchmark ${meta.runId}`,
    "",
    `Provider ${meta.provider}, model ${meta.model}. Halves: ${halves.join(", ")}. Runs: ${meta.args.runs}.`,
    `KPIs at t = ${T}, lambda = ${LAMBDA}. Expected cost and Brier are category-balanced; the rest are unweighted. Values are the mean over repeats (range in brackets).`,
    "",
  ];
  const mixed = Object.entries(kpis.variants).filter(([, v]) => v.configs.length > 1);
  const warnings = [
    ...meta.warnings,
    ...mixed.map(
      ([id, v]) => `${id} mixes configs across repeats: ${v.configs.map((c) => JSON.stringify(c)).join(", ")}`
    ),
  ];
  if (warnings.length > 0) lines.push("## Warnings", "", ...warnings.map((w) => `- ${w}`), "");

  lines.push(
    "## KPIs",
    "",
    "| Variant | Half | Rows | Expected cost | Brier | Cost (unweighted) | Accuracy | Review rate | Silent error rate | Invalid |",
    "|---|---|---|---|---|---|---|---|---|---|"
  );
  for (const [variant, v] of Object.entries(kpis.variants)) {
    if (v.status !== "ok") {
      lines.push(`| ${variant} | all | | ${v.status} | | | | | | |`);
      continue;
    }
    for (const half of halves) {
      const h = v.halves[half];
      if (!h) continue;
      lines.push(
        `| ${variant} | ${half} | ${h.rows} | ${cell(h.expectedCost)} | ${cell(h.brier)} | ${cell(h.cost)} | ${cell(h.accuracy)} | ${cell(h.reviewRate)} | ${cell(h.silentErrorRate)} | ${cell(h.invalid, 1)} |`
      );
    }
  }

  lines.push(
    "",
    "## Cost of a call",
    "",
    "| Variant | Config | Prompt tokens per row | Wall time per row (ms) | Truncated rows | Resource-limited rows |",
    "|---|---|---|---|---|---|"
  );
  for (const [variant, v] of Object.entries(kpis.variants)) {
    const configs = v.configs.map((c) => `ctx ${c.numCtx}, batch ${c.batchSize}, k ${c.k}`).join("; ");
    lines.push(
      `| ${variant} | ${configs || "n/a"} | ${v.promptTokensPerRow === null ? "n/a" : fmt(v.promptTokensPerRow, 1)} | ${v.wallMsPerRow === null ? "n/a" : fmt(v.wallMsPerRow, 1)} | ${v.truncatedRows} | ${v.resourceLimitedRows} |`
    );
  }

  lines.push(
    "",
    "## Resources",
    "",
    "Per variant and config, from the resource samples taken during its attempts (including superseded ones). Offloaded: part of the model ran on the CPU in at least one sample.",
    "",
    "| Variant | Config | Samples | Peak VRAM (MB) | VRAM total (MB) | Min free RAM (MB) | Offloaded |",
    "|---|---|---|---|---|---|---|"
  );
  const na = (x) => (x == null ? "n/a" : String(x));
  for (const r of kpis.resources ?? []) {
    lines.push(
      `| ${r.variant} | ${r.config ? `ctx ${r.config.numCtx}, batch ${r.config.batchSize}, k ${r.config.k}` : "n/a"} | ${r.samples} | ${na(r.peakVramMb)} | ${na(r.vramTotalMb)} | ${na(r.minFreeRamMb)} | ${r.offloaded} |`
    );
  }
  if (meta.hasGpu === false) lines.push("", "No GPU found (nvidia-smi): VRAM was not measured and the VRAM limit was not checked.");

  lines.push(
    "",
    "## Per-category accuracy",
    "",
    "Unweighted, per half, pooled over repeats.",
    "",
    "| Variant | Half | Category | Rows | Accuracy |",
    "|---|---|---|---|---|"
  );
  for (const [variant, v] of Object.entries(kpis.variants)) {
    for (const half of halves) {
      for (const c of v.halves[half]?.perCategory ?? []) {
        lines.push(`| ${variant} | ${half} | ${c.category} | ${c.rows} | ${fmt(c.accuracy)} |`);
      }
    }
  }
  lines.push(
    "",
    "## Top confusion pairs",
    "",
    "The 10 most frequent gold to predicted errors per variant and half, pooled over repeats. \"(no answer)\" is a missing answer; \"(not in list)\" a name outside the categories sent.",
    "",
    "| Variant | Half | Gold | Predicted | Count |",
    "|---|---|---|---|---|"
  );
  for (const [variant, v] of Object.entries(kpis.variants)) {
    for (const half of halves) {
      for (const c of v.halves[half]?.confusion ?? []) {
        lines.push(`| ${variant} | ${half} | ${c.gold} | ${c.predicted} | ${c.count} |`);
      }
    }
  }

  if (meta.gold?.leumi) {
    const l = meta.gold.leumi;
    lines.push(
      "",
      "## Leumi gold rows",
      "",
      `${l.rows} Leumi rows; ${l.withStoredMemo} with a stored memo, ${l.withDetails} with details matched from the export file.`
    );
  }

  if (meta.truncation.length > 0) {
    lines.push("", "## Truncation", "", ...meta.truncation.map((t) => `- ${t.variant}: ${t.message}`));
  }
  if (meta.notFeasible.length > 0) {
    lines.push("", "## Not feasible on this machine", "", ...meta.notFeasible.map((v) => `- ${v}`));
  }
  if (meta.configChanges.length > 0) {
    lines.push(
      "",
      "## Resource back-off",
      "",
      ...meta.configChanges.map(
        (c) =>
          `- ${c.variant} seed ${c.seed}: ${c.breaches.join(", ")}; ${JSON.stringify(c.from)} to ${c.to ? JSON.stringify(c.to) : "nothing left"}`
      )
    );
  }
  return `${lines.join("\n")}\n`;
}
