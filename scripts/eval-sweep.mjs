// `npm run eval:sweep -- <run-id> [<run-id> ...] [--baseline V0 | --baseline <variant>@<run-id>]
//   [--tstar-from <run-id>] [--per-class] [--out <dir>]`:
// reads rows.jsonl from benchmark run folders, sweeps the review threshold and
// compares every entry (variant@run-id) with its baseline. No model calls, no
// database. Writes sweep.md and sweep.json into the first run's folder.
// - `--baseline V0` (default): each entry against V0 from its own run.
// - `--baseline V1@<run-id>`: one baseline for every entry (config points).
// - `--tstar-from <run-id>`: entries without tune rows (test-only runs) take
//   t* from that run's tune half, matched by variant id.
// - `--per-class`: also fit per-category review thresholds on tune (prior
//   strength by grouped CV), apply them to test and compare with the global t*.
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { outIsSafe, UsageError } from "./eval/cli-support.mjs";

const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src");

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

function parse(argv, env) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        baseline: { type: "string" },
        "tstar-from": { type: "string" },
        "per-class": { type: "boolean" },
        out: { type: "string" },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch (error) {
    throw new UsageError(error.message);
  }
  if (parsed.positionals.length === 0) {
    throw new UsageError(
      "Usage: npm run eval:sweep -- <run-id> [<run-id> ...] [--baseline V0 | --baseline <variant>@<run-id>] [--tstar-from <run-id>] [--per-class] [--out <dir>]"
    );
  }
  const dataDir = env.SPENT_DATA_DIR ? path.resolve(env.SPENT_DATA_DIR) : path.resolve("data");
  const out = path.resolve(parsed.values.out ?? path.join(dataDir, "eval"));
  return {
    runs: parsed.positionals,
    baseline: parsed.values.baseline ?? "V0",
    tStarFrom: parsed.values["tstar-from"] ?? null,
    perClass: parsed.values["per-class"] ?? false,
    out,
  };
}

/** A run id under <out>/runs/, or a path to a run folder. */
function resolveRun(out, id) {
  const underRuns = path.join(out, "runs", id);
  for (const dir of [underRuns, path.resolve(id)]) {
    if (fs.existsSync(path.join(dir, "rows.jsonl"))) return dir;
  }
  throw new UsageError(`Run not found (no rows.jsonl): ${id} (looked in ${underRuns})`);
}

function readRows(dir) {
  return fs
    .readFileSync(path.join(dir, "rows.jsonl"), "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line, i) => {
      try {
        return JSON.parse(line);
      } catch {
        throw new UsageError(`${path.join(dir, "rows.jsonl")}: line ${i + 1} is not JSON`);
      }
    });
}

async function main() {
  const args = parse(process.argv.slice(2), process.env);
  const dirs = [...new Set(args.runs.map((id) => resolveRun(args.out, id)))];

  const runs = [];
  for (const dir of dirs) {
    const runId = path.basename(dir);
    if (runs.some((r) => r.runId === runId)) {
      throw new UsageError(`Two run folders share the id ${runId}; pass folders with distinct names.`);
    }
    runs.push({ runId, rows: readRows(dir) });
  }
  const tStarDir = args.tStarFrom === null ? null : resolveRun(args.out, args.tStarFrom);
  const tStarFrom = tStarDir === null ? null : { runId: path.basename(tStarDir), rows: readRows(tStarDir) };

  const target = dirs[0];
  if (!outIsSafe(target)) {
    throw new UsageError(
      `Refusing to write to ${target}: it must be git-ignored, outside a git work tree, or under the OS temp dir.`
    );
  }

  const report = await import(pathToFileURL(path.join(SRC_ROOT, "lib/categorization-eval/report.ts")).href);
  let comparison;
  try {
    comparison = report.compareRuns(runs, { baseline: args.baseline, tStarFrom, perClass: args.perClass });
  } catch (error) {
    throw new UsageError(error.message);
  }
  const json = { runs: runs.map((r) => r.runId), ...comparison };
  fs.writeFileSync(path.join(target, "sweep.json"), `${JSON.stringify(json, null, 2)}\n`);
  fs.writeFileSync(path.join(target, "sweep.md"), report.renderComparison(comparison));
  console.log(`Sweep written to ${path.join(target, "sweep.md")}`);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof UsageError ? error.message : error);
  process.exitCode = 1;
}
