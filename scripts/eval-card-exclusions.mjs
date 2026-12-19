// `npm run eval:exclusions -- --trip <tripId> [--add <rowId> ...] [--workspace Personal]
//   [--out <dir>] [--db <file>] [--tmp-dir <dir>]`:
// writes <out>/card-gold/exclusions.json, `{ ids, tripId, added, sampledMembers }`:
// every transaction in the workspace that is a member of the confirmed trip,
// for any membership reason, plus every --add id. The list covers all of the
// trip's rows, not only the sampled ones, because the replay stream drops them
// too; `sampledMembers` counts the members found in card-gold/sample.json.
// The trip is chosen by id only. Prints counts only: never a trip name, a
// description or an amount.
//
// The source database is never written: it is copied into a temp dir first
// and SPENT_DATA_DIR points at the copy before any src/server module loads.
// The copy holds real data in plaintext, so it is deleted on every way out.
import fs from "node:fs";
import os from "node:os";
import { registerHooks } from "node:module";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  assertTmpDirOutsideRepo,
  copyDatabaseReadOnly,
  outIsSafe,
  readCardSample,
  removeTempCopy,
  resolveDataPaths,
  sweepStaleCopies,
  UsageError,
} from "./eval/cli-support.mjs";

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

const USAGE =
  "Usage: npm run eval:exclusions -- --trip <tripId> [--add <rowId> ...] [--workspace Personal] [--out <dir>] [--db <file>] [--tmp-dir <dir>]";

function positiveId(flag, value) {
  const n = /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(n) || n < 1) throw new UsageError(`--${flag} must be a positive integer id`);
  return n;
}

function parse(argv, env) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        trip: { type: "string" },
        add: { type: "string", multiple: true },
        workspace: { type: "string" },
        out: { type: "string" },
        db: { type: "string" },
        "tmp-dir": { type: "string" },
      },
      strict: true,
    });
  } catch (error) {
    throw new UsageError(`${error.message}\n${USAGE}`);
  }
  const v = parsed.values;
  if (v.trip === undefined) throw new UsageError(`--trip is required.\n${USAGE}`);
  const added = [...new Set((v.add ?? []).map((id) => positiveId("add", id)))].sort((a, b) => a - b);
  return {
    tripId: positiveId("trip", v.trip),
    added,
    workspace: v.workspace ?? "Personal",
    ...resolveDataPaths(v, env),
  };
}

let tmpCopy = null;

// Idempotent, synchronous and never throws, so it can also run from "exit".
function cleanup() {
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

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"]) {
  const number = os.constants.signals[signal];
  if (number === undefined) continue;
  process.on(signal, () => {
    cleanup();
    process.exit(128 + number);
  });
}
process.on("exit", cleanup);

// Keeps each IN (...) list of getTransactionTripInfo well under SQLite's
// bound-parameter limit.
const MEMBERSHIP_CHUNK = 500;

const fromSrc = (rel) => pathToFileURL(path.join(SRC_ROOT, rel)).href;

async function main() {
  const args = parse(process.argv.slice(2), process.env);
  if (!outIsSafe(args.out)) {
    throw new UsageError(
      `Refusing to write to ${args.out}: --out must be git-ignored, outside a git work tree, or under the OS temp dir.`
    );
  }
  assertTmpDirOutsideRepo(args.tmpDir, REPO_ROOT);
  const sampleFile = path.join(args.out, "card-gold", "sample.json");
  const sample = readCardSample(sampleFile);

  for (const dir of sweepStaleCopies(args.tmpDir)) console.error(`Removed a stale database copy: ${dir}`);
  tmpCopy = copyDatabaseReadOnly(args.db, args.tmpDir);
  process.env.SPENT_DATA_DIR = tmpCopy;
  const [trips, workspaces, db] = await Promise.all([
    import(fromSrc("server/db/queries/trips.ts")),
    import(fromSrc("server/db/queries/workspaces.ts")),
    import(fromSrc("server/db/index.ts")),
  ]);

  const workspace = workspaces.listWorkspaces().find((w) => w.name === args.workspace);
  if (!workspace) {
    const names = workspaces.listWorkspaces().map((w) => w.name).join(", ");
    throw new UsageError(`Unknown workspace "${args.workspace}". Workspaces: ${names}`);
  }
  const trip = trips.getTrip(workspace.id, args.tripId);
  if (!trip) throw new UsageError(`No trip ${args.tripId} in workspace "${workspace.name}".`);
  // Membership only resolves against confirmed trips.
  if (trip.status !== "confirmed") {
    throw new UsageError(`Trip ${args.tripId} is ${trip.status}; only a confirmed trip has members.`);
  }

  if (args.added.length > 0) {
    const known = db
      .getDb()
      .prepare(
        `SELECT id FROM transactions WHERE workspace_id = ? AND id IN (${args.added.map(() => "?").join(",")})`
      )
      .all(workspace.id, ...args.added)
      .map((r) => r.id);
    const unknown = args.added.filter((id) => !known.includes(id));
    if (unknown.length > 0) {
      throw new UsageError(`--add ids not found in workspace "${workspace.name}": ${unknown.join(", ")}`);
    }
  }

  // Membership is resolved per row, so chunking the ids does not change it.
  const allIds = db
    .getDb()
    .prepare("SELECT id FROM transactions WHERE workspace_id = ? ORDER BY id")
    .all(workspace.id)
    .map((r) => r.id);
  const members = new Set();
  for (let i = 0; i < allIds.length; i += MEMBERSHIP_CHUNK) {
    const chunk = allIds.slice(i, i + MEMBERSHIP_CHUNK);
    const info = trips.getTransactionTripInfo(workspace.id, chunk);
    for (const id of chunk) {
      if (info[id]?.kind === "member" && info[id].tripId === args.tripId) members.add(id);
    }
  }
  const sampledMembers = sample.ids.filter((id) => members.has(id)).length;
  const ids = [...new Set([...members, ...args.added])].sort((a, b) => a - b);
  const addedNotMember = args.added.filter((id) => !members.has(id)).length;

  const target = path.join(args.out, "card-gold", "exclusions.json");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${JSON.stringify({ ids, tripId: args.tripId, added: args.added, sampledMembers }, null, 2)}\n`);

  console.log(`Sampled card rows: ${sample.ids.length}`);
  console.log(`Members of trip ${args.tripId}: ${members.size}`);
  console.log(`Sampled members of trip ${args.tripId}: ${sampledMembers}`);
  console.log(`Added by hand: ${args.added.length} (${addedNotMember} not already members)`);
  console.log(`Excluded ids written: ${ids.length}`);
  console.log(`Written to ${target}`);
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
