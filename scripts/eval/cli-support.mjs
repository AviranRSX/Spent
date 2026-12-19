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

export function parseCliArgs(argv, env = process.env) {
  const { values } = parseArgs({
    args: argv,
    options: {
      variant: { type: "string", multiple: true },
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
    },
    strict: true,
  });
  const v = { ...DEFAULTS, ...values };
  const dataDir = env.SPENT_DATA_DIR ? path.resolve(env.SPENT_DATA_DIR) : path.resolve("data");
  const out = path.resolve(v.out ?? path.join(dataDir, "eval"));
  const halves = v.halves.split(",").map((h) => h.trim());
  if (halves.length === 0 || halves.some((h) => h !== "tune" && h !== "test")) {
    throw new UsageError("--halves must be tune, test or tune,test");
  }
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
    halves: [...new Set(halves)],
    runs: positiveInt("runs", v.runs),
    batchSize: positiveInt("batch-size", v["batch-size"]),
    numCtx: positiveInt("num-ctx", v["num-ctx"]),
    k: v.k === undefined ? null : Number(v.k),
    leumiFile: v["leumi-file"] ? path.resolve(v["leumi-file"]) : null,
    workspace: v.workspace,
    until: v.until,
    provider: v.provider ?? null,
    model: v.model ?? null,
    ollamaUrl: v["ollama-url"] ?? null,
    out,
    excludeFile: path.resolve(v["exclude-file"] ?? path.join(out, "gold-exclusions.json")),
    conventionsFile: path.resolve(v["conventions-file"] ?? path.join(out, "conventions.json")),
    db: path.resolve(v.db ?? path.join(dataDir, "spent.db")),
    tmpDir: path.resolve(v["tmp-dir"] ?? os.tmpdir()),
    limits: { vramFraction, minFreeRamMb },
    resplit: Boolean(v.resplit),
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
 * Copies the source database into a fresh temp dir without writing to it.
 * With no -wal or -shm beside it, no connection has WAL content, so a byte
 * copy is complete (opening it read-only would create -wal and -shm files).
 * Otherwise a read-only connection runs VACUUM INTO; the files it needs
 * already exist. Returns the temp dir, which holds spent.db.
 */
export function copyDatabaseReadOnly(source, tmpParent) {
  if (!fs.existsSync(source)) throw new UsageError(`Database not found: ${source}`);
  fs.mkdirSync(tmpParent, { recursive: true });
  const dir = fs.mkdtempSync(path.join(tmpParent, "spent-eval-"));
  const target = path.join(dir, "spent.db");
  try {
    if (!fs.existsSync(`${source}-wal`) && !fs.existsSync(`${source}-shm`)) {
      fs.copyFileSync(source, target);
    } else {
      const db = new Database(source, { readonly: true, fileMustExist: true });
      try {
        db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`);
      } finally {
        db.close();
      }
    }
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

// ---------- report.md ----------

const T = 4;
const LAMBDA = 10;

const fmt = (x, digits = 3) => (Number.isFinite(x) ? x.toFixed(digits) : "n/a");
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

function spread(values, digits = 3) {
  const m = mean(values);
  if (values.length < 2) return fmt(m, digits);
  return `${fmt(m, digits)} (${fmt(Math.min(...values), digits)} to ${fmt(Math.max(...values), digits)})`;
}

/**
 * KPIs at t = 4, lambda = 10 per variant and half, averaged over repeats (the
 * range across repeats in brackets). Expected cost and Brier use
 * category-balanced weights; the rest are unweighted. Token and time per row
 * count each (variant, repeat, batch) once, over the final attempt's rows.
 */
export function renderReport({ meta, decisionRows, allRows, variants, halves, metrics }) {
  const { summarize, balancedWeights } = metrics;
  const lines = [
    `# Categorization benchmark ${meta.runId}`,
    "",
    `Provider ${meta.provider}, model ${meta.model}. Halves: ${halves.join(", ")}. Runs: ${meta.args.runs}.`,
    `KPIs at t = ${T}, lambda = ${LAMBDA}. Expected cost and Brier are category-balanced; the rest are unweighted. Values are the mean over repeats (range in brackets).`,
    "",
  ];
  if (meta.warnings.length > 0) {
    lines.push("## Warnings", "", ...meta.warnings.map((w) => `- ${w}`), "");
  }

  lines.push(
    "## KPIs",
    "",
    "| Variant | Half | Rows | Expected cost | Brier | Cost (unweighted) | Accuracy | Review rate | Silent error rate | Invalid |",
    "|---|---|---|---|---|---|---|---|---|---|"
  );
  for (const variant of variants) {
    const status = meta.variantStatus[variant];
    if (status !== "ok") {
      lines.push(`| ${variant} | all | | ${status} | | | | | | |`);
      continue;
    }
    for (const half of halves) {
      const byRepeat = new Map();
      for (const r of decisionRows) {
        if (r.variant !== variant || r.half !== half) continue;
        if (!byRepeat.has(r.repeat)) byRepeat.set(r.repeat, []);
        byRepeat.get(r.repeat).push(r);
      }
      if (byRepeat.size === 0) continue;
      const k = { cost: [], brier: [], uCost: [], acc: [], review: [], silent: [], invalid: [] };
      let n = 0;
      for (const rows of byRepeat.values()) {
        n = rows.length;
        const balanced = summarize(rows, { t: T, lambda: LAMBDA, weights: balancedWeights(rows) });
        const flat = summarize(rows, { t: T, lambda: LAMBDA, weights: rows.map(() => 1 / rows.length) });
        k.cost.push(balanced.cost);
        k.brier.push(balanced.brier);
        k.uCost.push(flat.cost);
        k.acc.push(flat.accuracy);
        k.review.push(flat.reviewRate);
        k.silent.push(flat.silentErrorRate);
        k.invalid.push(rows.filter((r) => r.invalid || r.predicted === null).length);
      }
      lines.push(
        `| ${variant} | ${half} | ${n} | ${spread(k.cost)} | ${spread(k.brier)} | ${spread(k.uCost)} | ${spread(k.acc)} | ${spread(k.review)} | ${spread(k.silent)} | ${spread(k.invalid, 1)} |`
      );
    }
  }

  lines.push(
    "",
    "## Cost of a call",
    "",
    "| Variant | Prompt tokens per row | Wall time per row (ms) | Truncated rows | Resource-limited rows |",
    "|---|---|---|---|---|"
  );
  for (const variant of variants) {
    const rows = decisionRows.filter((r) => r.variant === variant);
    const batches = new Map();
    for (const r of rows) batches.set(`${r.repeat}|${r.batchIndex}`, r);
    let tokens = 0;
    let ms = 0;
    for (const r of batches.values()) {
      tokens += r.promptTokens ?? 0;
      ms += r.durationMs;
    }
    const all = allRows.filter((r) => r.variant === variant);
    lines.push(
      `| ${variant} | ${rows.length ? fmt(tokens / rows.length, 1) : "n/a"} | ${rows.length ? fmt(ms / rows.length, 1) : "n/a"} | ${all.filter((r) => r.truncated).length} | ${all.filter((r) => r.resourceLimited).length} |`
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
