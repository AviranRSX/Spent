// `npm run eval:categorization`: runs prompt variants on the gold set and
// writes a run folder (see docs/superpowers/specs/2026-12-19-categorization-prompt-eval-design.md).
//
// The source database is never written: it is copied into a temp dir first
// and SPENT_DATA_DIR points at the copy before any src/server module loads.
// The copy holds real data in plaintext, so it is deleted on exit and on
// SIGINT. No API key is decrypted: cloud providers take their key from the
// environment.
//
// Resource back-off: runVariant runs a whole (variant, seed). After the first
// breached batch the remaining calls of that attempt are skipped, the attempt's
// rows are kept in rows.jsonl flagged `superseded`, and the whole (variant,
// seed) runs again with the stepped-down config.
import fs from "node:fs";
import os from "node:os";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  assertTmpDirOutsideRepo,
  copyDatabaseReadOnly,
  gitCommit,
  makeRunDir,
  outIsSafe,
  parseCliArgs,
  readCardSample,
  readExclusionIds,
  readJsonIfExists,
  readTripCategoryOverrides,
  leumiGoldCounts,
  removeTempCopy,
  sweepStaleCopies,
  computeKpis,
  renderReport,
  UsageError,
} from "./eval/cli-support.mjs";
import { checkConventions } from "./eval/check-conventions.mjs";
import { startSampler } from "./eval/resource-sampler.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const SRC_ROOT = path.join(REPO_ROOT, "src");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) {
      const target = path.join(SRC_ROOT, specifier.slice(2));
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

const PROVIDERS = ["hapoalim_bank_account", "leumi_bank_account"];
const SAMPLER_INTERVAL_MS = 2000;
const IDLE_SAMPLE_TIMEOUT_MS = 10_000;
const BASELINE_NOT_FEASIBLE =
  "Baseline does not fit on this machine within the resource limits. The local-model approach is not relevant here.";
const EXIT_BASELINE_NOT_FEASIBLE = 2;
const EXIT_TRUNCATED = 3;

let tmpCopy = null;
let sampler = null;

// Idempotent, synchronous and never throws, so it can also run from the
// "exit" event. A copy that cannot be deleted is printed and the exit code
// stays non-zero.
function cleanup() {
  try {
    sampler?.stop();
  } catch {
    // The sampler is best effort.
  }
  sampler = null;
  try {
    globalThis._db?.close();
  } catch {
    // Closing twice or after an error is fine.
  }
  globalThis._db = undefined;
  if (tmpCopy) {
    const dir = tmpCopy;
    tmpCopy = null;
    if (!removeTempCopy(dir) && !process.exitCode) process.exitCode = 1;
  }
}

// The temp copy holds real data in plaintext: remove it on every way out.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"]) {
  const number = os.constants.signals[signal];
  if (number === undefined) continue;
  process.on(signal, () => {
    cleanup();
    process.exit(128 + number);
  });
}
process.on("exit", cleanup);

const fromSrc = (rel) => pathToFileURL(path.join(SRC_ROOT, rel)).href;

async function loadModules() {
  const [gold, runner, tripVersions, variants, settings, workspaces, ollama, split, leumi, metrics, guard, db] =
    await Promise.all([
      import(fromSrc("server/eval/gold-set.ts")),
      import(fromSrc("server/eval/runner.ts")),
      import(fromSrc("server/eval/trip-versions.ts")),
      import(fromSrc("server/ai/prompt-variants.ts")),
      import(fromSrc("server/db/queries/settings.ts")),
      import(fromSrc("server/db/queries/workspaces.ts")),
      import(fromSrc("server/ai/providers/ollama.ts")),
      import(fromSrc("lib/categorization-eval/split.ts")),
      import(fromSrc("lib/categorization-eval/leumi-info.ts")),
      import(fromSrc("lib/categorization-eval/metrics.ts")),
      import(fromSrc("lib/categorization-eval/resource-guard.ts")),
      import(fromSrc("server/db/index.ts")),
    ]);
  return { ...gold, ...runner, ...tripVersions, ...variants, ...settings, ...workspaces, ...ollama, ...split, ...leumi, ...metrics, ...guard, ...db };
}

async function buildProvider(args, m) {
  const settings = m.getAISettings();
  const id = args.provider ?? settings.aiProvider;
  if (!args.provider && id !== "ollama") {
    throw new UsageError(
      id === "none"
        ? "No AI provider is configured. Pass --provider."
        : `The configured provider is ${id}, a cloud API. Pass --provider ${id} to send rows off this machine.`
    );
  }
  if (id === "ollama") {
    const url = (args.ollamaUrl ?? settings.ollamaUrl).replace(/\/+$/, "");
    const model = args.model ?? settings.ollamaModel;
    return { id, model, url, provider: new m.OllamaProvider(url, model) };
  }
  const cloud = {
    claude: { env: "ANTHROPIC_API_KEY", file: "server/ai/providers/claude.ts", cls: "ClaudeProvider", model: settings.claudeModel },
    openai: { env: "OPENAI_API_KEY", file: "server/ai/providers/openai.ts", cls: "OpenAIProvider", model: settings.openaiModel },
  }[id];
  if (!cloud) throw new UsageError(`Unknown provider: ${id}`);
  const key = process.env[cloud.env];
  if (!key) throw new UsageError(`--provider ${id} needs the ${cloud.env} environment variable.`);
  console.error(`Notice: ${id} is a cloud provider; gold rows are sent off this machine.`);
  const model = args.model ?? cloud.model;
  const mod = await import(fromSrc(cloud.file));
  return { id, model, url: null, provider: new mod[cloud.cls](key, model) };
}

function buildVariants(args, m) {
  const out = {};
  for (const id of args.variants) {
    let variant;
    try {
      variant = m.combineVariants(id.split("+"));
    } catch (error) {
      throw new UsageError(error.message);
    }
    if (variant.requiresConventions) {
      const conventions = readJsonIfExists(args.conventionsFile);
      if (!conventions) {
        throw new UsageError(
          args.gold === "v2" ? `V4 with --gold v2 needs ${args.conventionsFile}` : "V4 needs data/eval/conventions.json"
        );
      }
      variant.categoryDescriptionOverrides = conventions;
    }
    if (variant.examples && args.k !== null) variant.examples = args.k > 0 ? { k: args.k } : null;
    out[id] = variant;
  }
  return out;
}

async function attachLeumiInfo(args, m, workspaceId, rows) {
  const parser = (await import("../src/lib/imports/xlsx-parser.js")).default;
  const buffer = fs.readFileSync(args.leumiFile);
  const detected = await parser.detectWorkbookBuffer(buffer);
  if (!detected.ok || detected.templateType !== "leumi_bank_account") {
    throw new UsageError("--leumi-file is not a Leumi bank export");
  }
  const parsed = await parser.parseWorkbookBuffer(buffer, {
    templateType: "leumi_bank_account",
    sourceLabel: "leumi",
  });
  const leumiRows = rows.filter((r) => r.provider === "leumi_bank_account");
  const identifier = m.getDb().prepare("SELECT identifier FROM transactions WHERE id = ? AND workspace_id = ?");
  const stored = leumiRows.map((r) => ({
    id: r.id,
    date: r.date,
    chargedAmount: r.chargedAmount,
    identifier: identifier.get(r.id, workspaceId)?.identifier ?? null,
  }));
  const fileRows = parsed.transactions.map((t) => ({
    date: t.date,
    chargedAmount: t.chargedAmount,
    identifier: t.identifier == null ? undefined : String(t.identifier),
    memo: t.memo,
  }));
  const match = m.matchLeumiInfo(fileRows, stored);
  for (const row of leumiRows) row.details = match.infoById.get(row.id) ?? null;
  return {
    matched: match.matched,
    unmatchedStored: match.unmatchedStored.length,
    unmatchedFile: match.unmatchedFile,
    withDetails: match.infoById.size,
  };
}

// v1: completed bank rows up to --until. v2 adds the card sample by id, with
// its sampling weights; both exclusion lists apply to both parts.
function loadGold(args, m, workspaceId, excludeIds) {
  const bank = m.loadGoldSet({ workspaceId, until: args.until, providers: PROVIDERS, excludeIds });
  if (args.gold !== "v2") return bank;
  const sample = readCardSample(args.cardSampleFile);
  const card = m.loadGoldSet({ workspaceId, until: args.until, providers: [], excludeIds, ids: sample.ids, meta: sample.meta });
  const seen = new Set(bank.rows.map((r) => r.id));
  return {
    rows: [...bank.rows, ...card.rows.filter((r) => !seen.has(r.id))].sort((a, b) => a.id - b.id),
    excludedNaturalTransfer: bank.excludedNaturalTransfer + card.excludedNaturalTransfer,
  };
}

// v1 keeps split.json, stratified on the stored label as before. v2 (bank plus
// card) has its own split-v2.json, stratified on the scored label so a trip
// version falls in its everyday category's stratum instead of forming its own.
function loadSplit(args, m, rows, tripVersions) {
  const v2 = args.gold === "v2";
  const file = path.join(args.out, v2 ? "split-v2.json" : "split.json");
  const existing = args.resplit ? undefined : readJsonIfExists(file);
  let assignments = existing?.rows;
  if (!assignments) {
    const splitRows = v2 ? rows.map((r) => ({ ...r, gold: m.scoringLabel(r.gold, tripVersions) })) : rows;
    assignments = Object.fromEntries(m.hybridSplit(splitRows));
    fs.mkdirSync(args.out, { recursive: true });
    const body = { createdAt: new Date().toISOString(), workspace: args.workspace, until: args.until, rows: assignments };
    fs.writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`);
  }
  return new Map(Object.entries(assignments).map(([id, h]) => [Number(id), h]));
}

// v2's conventions must name every category the AI can choose (under any V4
// combination) and nothing else, so a gap or a stale name cannot hide.
function conventionsCoverage(args, m, workspaceId, tripVersions) {
  const conventions = readJsonIfExists(args.conventionsFile);
  if (!conventions || typeof conventions !== "object" || Array.isArray(conventions)) {
    throw new UsageError(`No conventions object in ${args.conventionsFile}`);
  }
  const names = m.aiCategoryNames(workspaceId, tripVersions);
  return { names, ...checkConventions(conventions, names) };
}

// Counts use the scored label (a trip version counts as its everyday category),
// as the runner's rare pooling does.
function goldStats(rows, half, m, tripVersions) {
  const byHalf = { tune: new Map(), test: new Map() };
  for (const r of rows) {
    const h = half.get(r.id);
    const label = m.scoringLabel(r.gold, tripVersions);
    if (h) byHalf[h].set(label, (byHalf[h].get(label) ?? 0) + 1);
  }
  const groups = {};
  for (const h of ["tune", "test"]) {
    groups[h] = {};
    for (const [label, n] of byHalf[h]) {
      const g = m.groupOf(label, byHalf[h]);
      groups[h][g] = (groups[h][g] ?? 0) + n;
    }
  }
  const orphanLabels = [];
  const labels = new Set([...byHalf.tune.keys(), ...byHalf.test.keys()]);
  for (const label of labels) {
    const tune = byHalf.tune.get(label) ?? 0;
    const test = byHalf.test.get(label) ?? 0;
    if (tune + test >= 2 && (tune === 0 || test === 0)) orphanLabels.push({ label, tune, test });
  }
  return {
    total: rows.length,
    byHalf: { tune: [...byHalf.tune.values()].reduce((a, b) => a + b, 0), test: [...byHalf.test.values()].reduce((a, b) => a + b, 0) },
    byHalfAndGroup: groups,
    unsplit: rows.filter((r) => !half.has(r.id)).length,
    orphanLabels,
    // A later re-import that fills stored memos shows up here.
    leumi: leumiGoldCounts(rows),
  };
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (!outIsSafe(args.out)) {
    throw new UsageError(
      `Refusing to write to ${args.out}: --out must be git-ignored, outside a git work tree, or under the OS temp dir.`
    );
  }
  assertTmpDirOutsideRepo(args.tmpDir, REPO_ROOT);
  for (const dir of sweepStaleCopies(args.tmpDir)) console.error(`Removed a stale database copy: ${dir}`);

  tmpCopy = copyDatabaseReadOnly(args.db, args.tmpDir);
  process.env.SPENT_DATA_DIR = tmpCopy;
  const m = await loadModules();

  const variants = buildVariants(args, m);
  const workspace = m.listWorkspaces().find((w) => w.name === args.workspace);
  if (!workspace) {
    const names = m.listWorkspaces().map((w) => w.name).join(", ");
    throw new UsageError(`Unknown workspace "${args.workspace}". Workspaces: ${names}`);
  }
  // --check-conventions never calls a model, so it needs no provider.
  const ai = args.checkConventions ? null : await buildProvider(args, m);

  const exclusions = readExclusionIds(args.excludeFile);
  const excludeIds = exclusions.ids;
  const cardExclusions = args.gold === "v2" ? readExclusionIds(args.cardExcludeFile) : null;
  const gold = loadGold(args, m, workspace.id, [...excludeIds, ...(cardExclusions?.ids ?? [])]);
  const leumi = args.leumiFile ? await attachLeumiInfo(args, m, workspace.id, gold.rows) : null;
  const tripOverrides = readTripCategoryOverrides(args.tripCategoriesFile);
  const tripVersions = m.loadTripVersions(workspace.id, tripOverrides);
  const half = loadSplit(args, m, gold.rows, tripVersions);

  const needsCoverage = args.gold === "v2" && Object.values(variants).some((v) => v.requiresConventions);
  if (args.checkConventions || needsCoverage) {
    const coverage = conventionsCoverage(args, m, workspace.id, tripVersions);
    const gap = coverage.missing.length > 0 || coverage.unknown.length > 0;
    if (args.checkConventions) {
      const tune = [...half.values()].filter((h) => h === "tune").length;
      const test = [...half.values()].filter((h) => h === "test").length;
      console.log(`Conventions: ${args.conventionsFile}`);
      console.log(`Gold rows: ${gold.rows.length} (tune ${tune}, test ${test}, unsplit ${gold.rows.length - tune - test})`);
      console.log(`Split: ${args.gold === "v2" ? "split-v2.json" : "split.json"}`);
      console.log(`AI categories: ${coverage.names.length}`);
      console.log(`Missing (${coverage.missing.length}): ${coverage.missing.join(", ")}`);
      console.log(`Unknown (${coverage.unknown.length}): ${coverage.unknown.join(", ")}`);
      return gap ? 2 : 0;
    }
    if (gap) {
      throw new UsageError(
        `V4 with --gold v2 needs a convention for every AI category in ${args.conventionsFile}. ` +
          `Missing: ${coverage.missing.join(", ") || "none"}. Unknown: ${coverage.unknown.join(", ") || "none"}.`
      );
    }
  }

  const run = makeRunDir(path.join(args.out, "runs"), args.variants);
  const file = (name) => path.join(run.dir, name);
  const appendJsonl = (name, value) => fs.appendFileSync(file(name), `${JSON.stringify(value)}\n`);
  fs.writeFileSync(
    file("gold.json"),
    `${JSON.stringify(gold.rows.map((r) => ({ ...r, half: half.get(r.id) ?? null })), null, 2)}\n`
  );
  fs.writeFileSync(file("rows.jsonl"), "");
  fs.writeFileSync(file("prompts.jsonl"), "");

  const meta = {
    runId: run.id,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    gitCommit: gitCommit(REPO_ROOT),
    args,
    workspace: workspace.name,
    provider: ai.id,
    model: ai.model,
    gold: goldStats(gold.rows, half, m, tripVersions),
    tripVersions: { count: tripVersions.size, overrides: tripOverrides.size },
    excluded: {
      exclusionList: excludeIds.length,
      exclusionsFileMissing: exclusions.missing,
      ...(cardExclusions && {
        cardExclusionList: cardExclusions.ids.length,
        cardExclusionsFileMissing: cardExclusions.missing,
      }),
      naturalTransfer: gold.excludedNaturalTransfer,
    },
    leumi,
    hasGpu: null,
    idleSample: null,
    warnings: [],
    variantStatus: {},
    configChanges: [],
    notFeasible: [],
    truncation: [],
  };
  if (ai.id === "ollama") {
    meta.warnings.push(
      "truncation uses Ollama prompt_eval_count plus eval_count; whether prompt_eval_count includes a cached prompt prefix is not verified yet: check it live before the num_ctx experiment (C3)"
    );
  }
  const writeMeta = () => fs.writeFileSync(file("meta.json"), `${JSON.stringify(meta, null, 2)}\n`);
  writeMeta();

  // ---------- resource sampler and guard ----------
  const limits = { vramFraction: args.limits.vramFraction, minFreeRamMb: args.limits.minFreeRamMb };
  const guardActive = ai.id === "ollama";
  let samplesSinceCheck = [];
  const allSamples = [];
  const windows = [];
  let latestSample = null;
  let firstSample;
  const firstSampleSeen = new Promise((resolve) => (firstSample = resolve));
  sampler = startSampler({
    intervalMs: SAMPLER_INTERVAL_MS,
    ollamaUrl: ai.url ?? "http://127.0.0.1:1",
    model: ai.model,
    onSample: (sample) => {
      latestSample = sample;
      appendJsonl("resources.jsonl", sample);
      allSamples.push(sample);
      samplesSinceCheck.push(sample);
      firstSample(sample);
    },
  });
  meta.hasGpu = sampler.hasGpu;
  if (!sampler.hasGpu) meta.warnings.push("no nvidia-smi: VRAM limit not checked");
  // The idle sample is taken before the first call loads the model.
  let idleTimer;
  meta.idleSample = await Promise.race([
    firstSampleSeen,
    new Promise((resolve) => (idleTimer = setTimeout(() => resolve(null), IDLE_SAMPLE_TIMEOUT_MS))),
  ]);
  clearTimeout(idleTimer);

  // Breaches of the samples since the last check plus the latest one, counting
  // only samples whose measurement started after this attempt's first call
  // returned (the model is loaded with this config; spec section 8). Older
  // samples describe the previous config. Once tripped the guard stays
  // tripped, and the attempt's remaining calls are skipped.
  function makeGuard(state) {
    return {
      check() {
        if (!guardActive) return [];
        const candidates = [...samplesSinceCheck, ...(latestSample ? [latestSample] : [])];
        samplesSinceCheck = [];
        const codes = new Set();
        for (const sample of candidates) {
          if (state.loadedAt === null || sample.measuredAt < state.loadedAt) continue;
          for (const c of m.breaches(sample, limits)) codes.add(c);
        }
        if (codes.size > 0 && !state.tripped) {
          state.tripped = [...codes];
          state.stop ??= "skipped after a resource breach";
        }
        return state.tripped ?? [];
      },
    };
  }

  function wrapProvider(state, numCtx) {
    return {
      async categorize(transactions, categories, options) {
        if (state.stop) throw new Error(state.stop);
        const firstLoad = state.loadedAt === null;
        try {
          return await ai.provider.categorize(transactions, categories, {
            ...options,
            onUsage: (usage) => {
              options?.onUsage?.(usage);
              state.loadedAt ??= new Date().toISOString();
              if (usage.promptTokens != null) {
                state.maxPromptTokens = Math.max(state.maxPromptTokens, usage.promptTokens);
              }
              // Prompt plus answer share num_ctx (ruling R19).
              if (m.isTruncated(usage.promptTokens ?? null, usage.outputTokens ?? null, numCtx)) {
                state.truncated = true;
                state.stop ??= "skipped after a truncated prompt";
              }
            },
          });
        } finally {
          // Measure placement right after the model loaded with this config.
          if (guardActive && firstLoad && state.loadedAt !== null) await sampler?.sampleNow();
        }
      },
    };
  }

  // ---------- runs ----------
  let systemPromptWritten = false;
  const allRows = [];
  const decisionRows = [];
  let exitCode = 0;

  outer: for (const id of args.variants) {
    const variant = variants[id];
    let config = { numCtx: args.numCtx, batchSize: args.batchSize, k: variant.examples?.k ?? 0 };
    let maxPromptTokens = 0;
    meta.variantStatus[id] = "ok";
    seeds: for (let seed = 1; seed <= args.runs; seed++) {
      for (let attempt = 1; ; attempt++) {
        const state = { stop: null, tripped: null, truncated: false, maxPromptTokens: 0, loadedAt: null };
        samplesSinceCheck = [];
        const current = { ...variant, examples: variant.examples && config.k > 0 ? { k: config.k } : null };
        const window = { variant: id, config, from: new Date().toISOString(), to: null };
        windows.push(window);
        const results = await m.runVariant({
          provider: wrapProvider(state, config.numCtx),
          variant: current,
          rows: gold.rows,
          half,
          halves: args.halves,
          workspaceId: workspace.id,
          repeat: seed,
          seed,
          config,
          examplePool: gold.rows,
          tripVersions,
          guard: makeGuard(state),
          onPrompt: (p) => {
            if (!systemPromptWritten) {
              appendJsonl("prompts.jsonl", { type: "system", systemPrompt: p.systemPrompt });
              systemPromptWritten = true;
            }
            appendJsonl("prompts.jsonl", {
              type: "user", variant: id, repeat: seed, seed, attempt, batchIndex: p.batchIndex, config, userPrompt: p.userPrompt,
            });
          },
        });
        window.to = new Date().toISOString();
        maxPromptTokens = Math.max(maxPromptTokens, state.maxPromptTokens);
        const final = !state.truncated && !state.tripped;
        for (const r of results) {
          const row = { ...r, config };
          appendJsonl("rows.jsonl", { ...row, attempt, superseded: !final });
          allRows.push(row);
          if (final) decisionRows.push(row);
        }
        if (state.truncated) {
          meta.variantStatus[id] = `truncated at num_ctx ${config.numCtx}`;
          meta.truncation.push({ variant: id, message: `truncated at num_ctx ${config.numCtx}, raise --num-ctx` });
          exitCode = EXIT_TRUNCATED;
          break seeds;
        }
        if (final) break;
        const next = m.stepDown(config, maxPromptTokens);
        meta.configChanges.push({ variant: id, seed, attempt, breaches: state.tripped, from: config, to: next });
        writeMeta();
        if (next === null) {
          meta.variantStatus[id] = "not feasible on this machine";
          if (id === args.baseline) {
            exitCode = EXIT_BASELINE_NOT_FEASIBLE;
            break outer;
          }
          meta.notFeasible.push(id);
          break seeds;
        }
        config = next;
      }
    }
  }

  sampler.stop();
  sampler = null;
  meta.finishedAt = new Date().toISOString();
  writeMeta();
  const kpis = computeKpis({
    meta,
    decisionRows,
    allRows,
    variants: args.variants,
    halves: args.halves,
    metrics: m,
    samples: allSamples,
    windows,
  });
  fs.writeFileSync(file("report.json"), `${JSON.stringify(kpis, null, 2)}\n`);
  fs.writeFileSync(file("report.md"), renderReport({ meta, kpis, halves: args.halves }));

  if (exitCode === EXIT_BASELINE_NOT_FEASIBLE) console.error(BASELINE_NOT_FEASIBLE);
  if (exitCode === EXIT_TRUNCATED) {
    console.error(`Some variants were truncated: ${meta.truncation.map((t) => `${t.variant} ${t.message}`).join("; ")}`);
  }
  console.log(`Run written to ${run.dir}`);
  return exitCode;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(error instanceof UsageError ? error.message : error);
  process.exitCode = 1;
} finally {
  cleanup();
}
