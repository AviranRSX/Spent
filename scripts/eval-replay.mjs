// `npm run eval:replay -- --variant <id> --policy global:<t> | per-class:<sweep-run-id>
//   [--gold v2] [--runs 1] [--out <dir>] [--db <file>] [--tmp-dir <dir>] [--provider ...]`:
// replays the workspace's categorization month by month with the production
// pipeline (spec "Full-pipeline replay (part 4)") and writes
// <out>/replays/<run-id>/ rows.jsonl, report.md, report.json and view.html.
//
// The source database is never written: it is copied into a temp dir first
// and SPENT_DATA_DIR points at the copy before any src/server module loads.
// Each repeat's replay works on its own copy of that copy (runReplay), made
// inside the first copy's folder. The copies hold real data in plaintext, so
// they are deleted on exit and on a signal; a copy left by a killed run is
// swept on the next run. The output folder holds real
// descriptions (view.html), so --out must be git-ignored or outside the repo.
// The console prints counts and KPIs only.
import fs from "node:fs";
import os from "node:os";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  assertTmpDirOutsideRepo,
  closeAndRemoveCopies,
  copyDatabaseReadOnly,
  gitCommit,
  makeRunDir,
  outIsSafe,
  parseReplayArgs,
  policyFromSweep,
  readExclusionIds,
  readJsonIfExists,
  readTripCategoryOverrides,
  REPLAY_COPY_NAME,
  sweepStaleCopies,
  UsageError,
} from "./eval/cli-support.mjs";
import { checkConventions } from "./eval/check-conventions.mjs";
import { buildProvider, buildVariant, loadGold } from "./eval/cli-models.mjs";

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

const EXIT_PROVIDER_FAILED = 2;

let tmpCopy = null;
// Set once src/server/eval/replay.ts is loaded.
let abortReplay = null;

// Idempotent, synchronous and never throws, so it can also run from "exit"
// and from a signal, when runReplay's own cleanup never runs.
function cleanup() {
  const copyDir = tmpCopy;
  tmpCopy = null;
  if (!closeAndRemoveCopies({ abortReplay, copyDir }) && !process.exitCode) process.exitCode = 1;
}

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
  const mods = await Promise.all([
    import(fromSrc("server/eval/gold-set.ts")),
    import(fromSrc("server/eval/replay.ts")),
    import(fromSrc("server/eval/runner.ts")),
    import(fromSrc("server/eval/trip-versions.ts")),
    import(fromSrc("server/ai/prompt-variants.ts")),
    import(fromSrc("server/db/queries/settings.ts")),
    import(fromSrc("server/db/queries/workspaces.ts")),
    import(fromSrc("server/ai/providers/ollama.ts")),
    import(fromSrc("lib/categorization-eval/replay-report.ts")),
    import(fromSrc("server/db/index.ts")),
  ]);
  return Object.assign({}, ...mods);
}

function loadPolicy(args) {
  if (args.policy.kind === "global") {
    return { policy: { global: args.policy.t, byClass: {}, m: Infinity }, label: `global t=${args.policy.t}` };
  }
  const file = path.join(args.out, "runs", args.policy.runId, "sweep.json");
  const sweep = readJsonIfExists(file);
  if (sweep === undefined) throw new UsageError(`No sweep.json for run ${args.policy.runId}: ${file}`);
  const policy = policyFromSweep(sweep, args.variant, args.policy.runId);
  const m = policy.m === Infinity ? "infinity" : policy.m;
  return { policy, label: `per-category from ${args.policy.runId} (global ${policy.global}, m ${m})` };
}

/**
 * The benchmark's trip version overrides (trip version id to everyday id),
 * written into the temp copy so the pipeline and the scoring both see them.
 * Returns how many were applied and skipped (an id outside the workspace or an
 * everyday category that already has a trip version).
 */
function applyTripOverrides(db, workspaceId, overrides) {
  const update = db.prepare(
    `UPDATE categories SET trip_version_of = ?
      WHERE id = ? AND workspace_id = ? AND kind = 'expense'
        AND EXISTS (SELECT 1 FROM categories e WHERE e.id = ? AND e.workspace_id = ? AND e.kind = 'expense')`
  );
  let applied = 0;
  let skipped = 0;
  for (const [tripId, everydayId] of overrides) {
    try {
      const changes = update.run(everydayId, tripId, workspaceId, everydayId, workspaceId).changes;
      if (changes === 1) applied += 1;
      else skipped += 1;
    } catch {
      skipped += 1;
    }
  }
  return { applied, skipped };
}

// A parse error's message can quote the model's answer, which can quote a
// description; the pipeline logs the error, so only known-safe text passes.
function safeError(error) {
  const message = String(error?.message ?? "");
  if (/^(Ollama request failed: \d+|fetch failed|.*declined to categorize this batch\.)$/.test(message)) return message;
  return `AI call failed (${error?.name ?? "Error"}${error?.code ? ` ${error.code}` : ""})`;
}

/**
 * Passes the repeat's seed and counts failed calls (a failed batch leaves its
 * rows reviewed). Errors are rethrown with a sanitized message.
 */
function countingProvider(provider, seed, stats) {
  return {
    async categorize(transactions, categories, options) {
      stats.calls += 1;
      try {
        return await provider.categorize(transactions, categories, {
          ...options,
          sampling: { ...options?.sampling, seed },
        });
      } catch (error) {
        stats.failures += 1;
        const safe = safeError(error);
        stats.reasons[safe] = (stats.reasons[safe] ?? 0) + 1;
        throw new Error(safe);
      }
    },
  };
}

const fmt = (x) => (Number.isFinite(x) ? x.toFixed(3) : "n/a");

async function main() {
  const args = parseReplayArgs(process.argv.slice(2));
  if (!outIsSafe(args.out)) {
    throw new UsageError(
      `Refusing to write to ${args.out}: --out must be git-ignored, outside a git work tree, or under the OS temp dir.`
    );
  }
  assertTmpDirOutsideRepo(args.tmpDir, REPO_ROOT);
  for (const dir of sweepStaleCopies(args.tmpDir)) console.error(`Removed a stale database copy: ${dir}`);
  for (const dir of sweepStaleCopies(args.tmpDir, { pattern: REPLAY_COPY_NAME })) {
    console.error(`Removed a stale replay copy: ${dir}`);
  }
  const { policy, label: policyLabel } = loadPolicy(args);

  tmpCopy = copyDatabaseReadOnly(args.db, args.tmpDir);
  process.env.SPENT_DATA_DIR = tmpCopy;
  const copyFile = path.join(tmpCopy, "spent.db");
  const m = await loadModules();
  abortReplay = m.abortActiveReplay;

  const variant = buildVariant(args.variant, args, m);
  if (variant.examples || variant.samples) {
    throw new UsageError(`${args.variant} needs examples or samples, which the production pipeline does not support`);
  }
  const workspace = m.listWorkspaces().find((w) => w.name === args.workspace);
  if (!workspace) {
    const names = m.listWorkspaces().map((w) => w.name).join(", ");
    throw new UsageError(`Unknown workspace "${args.workspace}". Workspaces: ${names}`);
  }
  const ai = await buildProvider(args, m, fromSrc);
  const warnings = [];

  const overrides = readTripCategoryOverrides(args.tripCategoriesFile);
  const tripOverrides = applyTripOverrides(m.getDb(), workspace.id, overrides);
  if (tripOverrides.skipped > 0) {
    warnings.push(`${tripOverrides.skipped} trip version override(s) could not be applied to the copy`);
  }
  const tripVersions = m.loadTripVersions(workspace.id);

  if (args.gold === "v2" && variant.requiresConventions) {
    const gap = checkConventions(variant.categoryDescriptionOverrides, m.aiCategoryNames(workspace.id, tripVersions));
    if (gap.missing.length > 0 || gap.unknown.length > 0) {
      throw new UsageError(
        `V4 with --gold v2 needs a convention for every AI category in ${args.conventionsFile}. ` +
          `Missing: ${gap.missing.join(", ") || "none"}. Unknown: ${gap.unknown.join(", ") || "none"}.`
      );
    }
  }

  const exclusions = readExclusionIds(args.excludeFile);
  const cardExclusions = args.gold === "v2" ? readExclusionIds(args.cardExcludeFile) : { ids: [], missing: false };
  const excludeIds = [...new Set([...exclusions.ids, ...cardExclusions.ids])];
  const gold = loadGold(args, m, workspace.id, excludeIds);
  const goldLabels = new Map(gold.rows.map((r) => [r.id, r.gold]));
  const split = readJsonIfExists(args.splitFile)?.rows ?? {};
  const halfOf = (id) => split[String(id)] ?? null;
  if (Object.keys(split).length === 0) warnings.push(`no split file (${path.basename(args.splitFile)}): tune and test KPIs are not reported`);

  const info = new Map(
    m
      .getDb()
      .prepare("SELECT id, date, provider, description FROM transactions WHERE workspace_id = ?")
      .all(workspace.id)
      .map((r) => [r.id, r])
  );

  const run = makeRunDir(path.join(args.out, "replays"), [
    args.variant,
    args.policy.kind === "global" ? `global${args.policy.t}` : "perclass",
  ]);
  const file = (name) => path.join(run.dir, name);
  fs.writeFileSync(file("rows.jsonl"), "");

  const startedAt = new Date().toISOString();
  const repeats = [];
  const viewRows = [];
  const providerStats = [];
  let goldMissing = 0;
  for (let repeat = 1; repeat <= args.runs; repeat++) {
    const stats = { repeat, calls: 0, failures: 0, reasons: {} };
    providerStats.push(stats);
    console.log(`Replay ${repeat} of ${args.runs}...`);
    const rows = await m.runReplay({
      dbPath: copyFile,
      workspaceId: workspace.id,
      excludeIds,
      goldLabels,
      variant,
      policy,
      provider: countingProvider(ai.provider, repeat, stats),
      // Inside the outer copy's folder, so every copy goes with it.
      tmpDir: tmpCopy,
    });
    fs.appendFileSync(file("rows.jsonl"), rows.map((r) => `${JSON.stringify({ ...r, repeat })}\n`).join(""));
    for (const r of rows) {
      const t = info.get(r.rowId);
      viewRows.push({ ...r, repeat, date: t?.date ?? "", provider: t?.provider ?? "", description: t?.description ?? "" });
    }
    const scopes = m.replayKpis(rows, halfOf);
    repeats.push({ repeat, scopes });
    if (repeat === 1) {
      const seen = new Set(rows.map((r) => r.rowId));
      goldMissing = gold.rows.filter((r) => !seen.has(r.id)).length;
    }
    if (stats.failures > 0) {
      const reasons = Object.entries(stats.reasons).map(([r, n]) => `${r} x${n}`).join("; ");
      warnings.push(`repeat ${repeat}: ${stats.failures} of ${stats.calls} AI calls failed (${reasons}); their rows count as reviewed`);
    }
    const s = scopes.all?.balanced;
    console.log(
      `  rows ${rows.length}, gold ${s?.goldRows ?? 0}, AI calls ${stats.calls} (${stats.failures} failed); ` +
        `cost ${fmt(s?.cost)}, review rate ${fmt(s?.reviewRate)}, silent error rate ${fmt(s?.silentErrorRate)}, ` +
        `propagated ${s?.propagated.rows ?? 0}, labels not applied ${s?.labelNotApplied ?? 0}`
    );
  }

  const meta = {
    runId: run.id,
    startedAt,
    finishedAt: new Date().toISOString(),
    gitCommit: gitCommit(REPO_ROOT),
    variant: args.variant,
    policy: policyLabel,
    policyDetail: { ...policy, m: policy.m === Infinity ? null : policy.m },
    provider: ai.id,
    model: ai.model,
    workspace: workspace.name,
    repeats: args.runs,
    excluded: excludeIds.length,
    exclusionFilesMissing: { bank: exclusions.missing, card: cardExclusions.missing },
    goldRows: gold.rows.length,
    goldMissing,
    tripOverrides,
    providerStats,
    warnings,
  };
  fs.writeFileSync(file("report.json"), `${JSON.stringify({ meta, repeats }, null, 2)}\n`);
  fs.writeFileSync(file("report.md"), m.renderReplayReport(meta, repeats));
  fs.writeFileSync(
    file("view.html"),
    m.renderReplayView({ title: `Replay ${run.id}: ${args.variant}, ${policyLabel}`, rows: viewRows })
  );
  console.log(`Replay written to ${run.dir}`);

  const calls = providerStats.reduce((a, s) => a + s.calls, 0);
  const failures = providerStats.reduce((a, s) => a + s.failures, 0);
  if (calls > 0 && failures === calls) {
    console.error(`Every AI call failed (${ai.id} at ${ai.url ?? "its API"}): the replay has no AI answers.`);
    return EXIT_PROVIDER_FAILED;
  }
  return 0;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(error instanceof UsageError ? error.message : error);
  process.exitCode = 1;
} finally {
  cleanup();
}
