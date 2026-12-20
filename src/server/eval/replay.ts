import "server-only";

import Database from "better-sqlite3";
import fs from "fs";
import os from "os";
import path from "path";
import { ruleMatches } from "@/lib/categorization-rules";
import { policyReviews, type ClassPolicy } from "@/lib/categorization-eval/class-thresholds";
import type { ReplayRoute, ReplayRow } from "@/lib/categorization-eval/replay-report";
import type { RowResult } from "@/lib/categorization-eval/types";
import type { PromptVariant } from "../ai/prompt-variants";
import type { AIProvider } from "../ai/types";
import { runMigrations } from "../db/migrate";
import { getAllCategories } from "../db/queries/categories";
import { listRules } from "../db/queries/categorization-rules";
import { applyCategoryDecision, approveCategory } from "../lib/category-decisions";
import { normalizeMerchant } from "../lib/merchant-normalization";
import { detectKind } from "../lib/transfers";
import { categorizeWorkspaceTransactions } from "../sync/categorization";
import { loadTripVersions, scoringLabel } from "./trip-versions";

export type { ReplayRoute, ReplayRow } from "@/lib/categorization-eval/replay-report";

export interface ReplayOptions {
  /** Source database. Only read: the replay works on its own temp copy. */
  dbPath: string;
  workspaceId: number;
  excludeIds: number[];
  /** Row id to gold label (category name, trip versions allowed). */
  goldLabels: Map<number, string>;
  variant: PromptVariant;
  policy: ClassPolicy;
  provider: AIProvider;
  /** Where the temp copy goes; must be outside the current directory. Defaults to the OS temp dir. */
  tmpDir?: string;
}

type StoredRow = Record<string, unknown> & {
  id: number;
  date: string;
  provider: string;
  description: string;
  charged_amount: number;
  category_id: number | null;
};

interface TrueLabel {
  name: string;
  /** The stored category id for non-gold rows; gold rows are resolved by name. */
  id: number | null;
}

interface HistoryEntry {
  normalizedDescription: string;
  kind: string;
  everyday: string | null;
  unreviewedWrong: boolean;
}

function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Copies the source into a fresh temp dir without writing to it: a read-only
 * VACUUM INTO while a connection is live (a -shm exists), otherwise a byte copy
 * of the file and any -wal, which SQLite recovers in the copy.
 */
function copySource(source: string, tmpParent: string): { dir: string; file: string } {
  const resolved = path.resolve(source);
  if (!fs.existsSync(resolved)) throw new Error(`Database not found: ${source}`);
  const parent = path.resolve(tmpParent);
  if (isInside(process.cwd(), parent)) {
    throw new Error(`The replay copy holds real data and must live outside ${process.cwd()}: ${parent}`);
  }
  fs.mkdirSync(parent, { recursive: true });
  const dir = fs.mkdtempSync(path.join(parent, "spent-replay-"));
  const file = path.join(dir, "spent.db");
  try {
    // Lets the CLI's stale sweep tell a running replay's copy from a leftover.
    fs.writeFileSync(path.join(dir, "owner.pid"), String(process.pid));
    if (fs.existsSync(`${resolved}-shm`)) {
      const src = new Database(resolved, { readonly: true, fileMustExist: true });
      try {
        src.prepare("VACUUM INTO ?").run(file);
      } finally {
        src.close();
      }
    } else {
      fs.copyFileSync(resolved, file);
      if (fs.existsSync(`${resolved}-wal`)) fs.copyFileSync(`${resolved}-wal`, `${file}-wal`);
    }
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  if (path.resolve(file) === resolved) throw new Error("The replay copy must not be the source");
  return { dir, file };
}

const monthOf = (date: string) => date.slice(0, 7);

/**
 * Replays the workspace's categorization month by month (spec part 4) on a
 * temp copy of `dbPath`: transactions, merchant memory, corrections and rules
 * are removed, then each import batch (provider by calendar month, in month
 * then provider order) is inserted uncategorized and run through the
 * production pipeline with the injected provider, variant and review policy.
 * Reviewed rows take their true label as the user would; the rest keep the
 * pipeline's answer and feed later batches. A rule comes back right after the
 * batch holding its first matching row.
 *
 * While it runs, `getDb()` returns the copy, so nothing else in the process
 * may use the database. The copy is deleted at the end.
 */
interface ActiveReplay {
  db: Database.Database | null;
  dir: string;
  /** The connection `getDb()` returned before the replay (the caller's). */
  previous: Database.Database | undefined;
}

// The replay in progress, so a signal handler can remove its copy: a signal
// ends the process without running runReplay's finally.
let active: ActiveReplay | null = null;

/**
 * Closes the running replay's copy and deletes its folder, for a signal
 * handler or a crash path that will not wait for `runReplay` to finish. It
 * returns the connection the replay replaced so the caller can close it too.
 * `globalThis._db` keeps pointing at the closed copy, so any query the replay
 * still makes fails instead of opening another database. Synchronous,
 * idempotent and never throws; null when no replay is running.
 */
export function abortActiveReplay(): { previous: Database.Database | undefined; removed: boolean } | null {
  const current = active;
  if (!current) return null;
  active = null;
  try {
    current.db?.close();
  } catch {
    // Already closed.
  }
  return { previous: current.previous, removed: removeCopy(current.dir) };
}

function removeCopy(dir: string): boolean {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    return true;
  } catch (error) {
    try {
      console.error(
        `WARNING: could not delete the replay database copy ${dir} (${String(error)}). It holds real data: delete it by hand.`
      );
    } catch {
      // Logging must not break cleanup.
    }
    return false;
  }
}

/**
 * Replays the workspace's categorization month by month (spec part 4) on a
 * temp copy of `dbPath`: transactions, merchant memory, corrections and rules
 * are removed, then each import batch (provider by calendar month, in month
 * then provider order) is inserted uncategorized and run through the
 * production pipeline with the injected provider, variant and review policy.
 * Reviewed rows take their true label as the user would; the rest keep the
 * pipeline's answer and feed later batches. A rule comes back right after the
 * batch holding its first matching row.
 *
 * While it runs, `getDb()` returns the copy, so nothing else in the process
 * may use the database, and only one replay runs at a time. The copy is
 * deleted at the end, or by `abortActiveReplay`.
 */
export async function runReplay(opts: ReplayOptions): Promise<ReplayRow[]> {
  if (active) throw new Error("A replay is already running in this process");
  const { dir, file } = copySource(opts.dbPath, opts.tmpDir ?? os.tmpdir());
  const previous = globalThis._db;
  const mine: ActiveReplay = { db: null, dir, previous };
  active = mine;
  try {
    // Opened inside the try so a failed open still removes the copy.
    const db = new Database(file);
    mine.db = db;
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    db.pragma("busy_timeout = 5000");
    runMigrations(db);
    globalThis._db = db;
    return await replayOnCopy(db, opts);
  } finally {
    // After an abort the copy is already gone and the process is exiting.
    if (active === mine) {
      active = null;
      globalThis._db = previous;
      mine.db?.close();
      removeCopy(dir);
    }
  }
}

async function replayOnCopy(db: Database.Database, opts: ReplayOptions): Promise<ReplayRow[]> {
  const ws = opts.workspaceId;
  const workspace = db.prepare("SELECT name FROM workspaces WHERE id = ?").get(ws) as
    | { name: string }
    | undefined;
  if (!workspace) throw new Error(`Workspace ${ws} not found`);

  const excluded = new Set(opts.excludeIds);
  const columns = (db.prepare("PRAGMA table_info(transactions)").all() as { name: string }[]).map(
    (c) => c.name
  );
  const snapshot = db
    .prepare("SELECT * FROM transactions WHERE workspace_id = ? ORDER BY date, id")
    .all(ws) as StoredRow[];
  const rules = listRules(ws);
  const ruleRows = new Map(
    (
      db.prepare("SELECT * FROM categorization_rules WHERE workspace_id = ?").all(ws) as Array<
        Record<string, unknown> & { id: number }
      >
    ).map((r) => [r.id, r])
  );

  // Trip assignments reference transactions with ON DELETE CASCADE: they must
  // survive until their rows come back with the same ids.
  db.pragma("foreign_keys = OFF");
  try {
    db.transaction(() => {
      for (const table of ["transactions", "merchant_categories", "category_corrections", "categorization_rules"]) {
        db.prepare(`DELETE FROM ${table} WHERE workspace_id = ?`).run(ws);
      }
    })();
  } finally {
    db.pragma("foreign_keys = ON");
  }

  const categories = getAllCategories(ws);
  const categoryName = new Map(categories.map((c) => [c.id, c.name]));
  const versions = loadTripVersions(ws);
  const everyday = (name: string | null) => (name === null ? null : scoringLabel(name, versions));

  const trueLabel = (row: StoredRow): TrueLabel | null => {
    const gold = opts.goldLabels.get(row.id);
    if (gold !== undefined) return { name: gold, id: null };
    if (row.category_id == null) return null;
    const name = categoryName.get(row.category_id);
    return name === undefined ? null : { name, id: row.category_id };
  };
  // A name can exist in both kinds (for example Transfers): prefer the row's kind.
  const resolveId = (label: TrueLabel, kind: string): number | null => {
    if (label.id !== null) return label.id;
    const matches = categories.filter((c) => c.name === label.name);
    return (matches.find((c) => c.kind === kind) ?? matches[0])?.id ?? null;
  };

  // The pipeline only calls the policy for AI rows with a confidence.
  const reviewPolicy = (name: string, confidence: number | null) =>
    confidence == null ||
    policyReviews(
      { predicted: name, predictedScored: everyday(name), invalid: false, confidence } as RowResult,
      opts.policy
    );

  const batches = new Map<string, StoredRow[]>();
  for (const row of snapshot) {
    if (excluded.has(row.id)) continue;
    const key = `${monthOf(row.date)} ${row.provider}`;
    const list = batches.get(key) ?? [];
    list.push(row);
    batches.set(key, list);
  }
  const batchKeys = Array.from(batches.keys()).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const insert = db.prepare(
    `INSERT INTO transactions (${columns.join(", ")}) VALUES (${columns.map((c) => `@${c}`).join(", ")})`
  );
  const reset: Record<string, unknown> = {
    category_id: null,
    category_source: null,
    ai_confidence: null,
    needs_review: 0,
    category_decided_at: null,
  };
  const readState = db.prepare(
    `SELECT t.category_id AS categoryId, c.name AS categoryName, t.ai_confidence AS confidence,
            t.needs_review AS needsReview, t.kind
       FROM transactions t
       LEFT JOIN categories c ON c.id = t.category_id AND c.workspace_id = t.workspace_id
      WHERE t.workspace_id = ? AND t.id = ?`
  );
  type State = {
    categoryId: number | null;
    categoryName: string | null;
    confidence: number | null;
    needsReview: number;
    kind: string;
  };
  const insertRule = (rule: Record<string, unknown>) => {
    const keys = Object.keys(rule);
    db.prepare(
      `INSERT INTO categorization_rules (${keys.join(", ")}) VALUES (${keys.map((k) => `@${k}`).join(", ")})`
    ).run(rule);
  };

  const pendingRules = [...rules];
  const history: HistoryEntry[] = [];
  const out: ReplayRow[] = [];

  for (const key of batchKeys) {
    const batch = batches.get(key) as StoredRow[];
    db.transaction(() => {
      for (const row of batch) {
        const params: Record<string, unknown> = {};
        for (const c of columns) params[c] = c in reset ? reset[c] : row[c];
        // As production's insert: the kind is detected, not copied.
        params.kind = detectKind(row.description, row.provider, row.charged_amount);
        insert.run(params);
      }
    })();

    const inBatch = new Set(batch.map((r) => r.id));
    const decisions = new Map<number, { route: ReplayRoute; kind: string; normalizedDescription: string }>();
    await categorizeWorkspaceTransactions(
      ws,
      workspace.name,
      undefined,
      (event) => {
        if (event.type === "decision" && inBatch.has(event.transactionId)) {
          decisions.set(event.transactionId, {
            route: event.route,
            kind: event.kind,
            normalizedDescription: event.normalizedDescription,
          });
        }
      },
      { aiProvider: opts.provider, promptVariant: opts.variant, reviewPolicy }
    );

    const batchEntries: HistoryEntry[] = [];
    for (const row of batch) {
      const decision = decisions.get(row.id);
      if (!decision) continue;
      const state = readState.get(ws, row.id) as State;
      const isAi = decision.route === "ai";
      const predicted = isAi ? everyday(state.categoryName) : state.categoryName;
      // No answer (failed batch, skipped or invalid) counts as reviewed, as
      // production's null-confidence rule; other routes are never reviewed.
      const reviewed = isAi ? state.categoryId == null || state.needsReview === 1 : false;
      const label = trueLabel(row);

      // Approve vs correct is decided on everyday terms: an answer that differs
      // from the label only by trip mapping is right, so it is approved.
      let labelApplied: boolean | null = null;
      if (reviewed && label) {
        if (state.categoryId != null && everyday(state.categoryName) === everyday(label.name)) {
          labelApplied = approveCategory(ws, row.id).ok;
        } else {
          const id = resolveId(label, state.kind);
          labelApplied = id !== null && applyCategoryDecision(ws, row.id, id, { learn: true }).ok;
        }
      }

      const final = (readState.get(ws, row.id) as State).categoryName;
      const isGold = opts.goldLabels.has(row.id);
      const wrongEveryday = label !== null && everyday(final) !== everyday(label.name);
      const winner = everyday(predicted);
      const propagated =
        decision.route === "database" &&
        wrongEveryday &&
        history.some(
          (h) =>
            h.unreviewedWrong &&
            h.kind === decision.kind &&
            h.normalizedDescription === decision.normalizedDescription &&
            h.everyday === winner
        );

      out.push({
        rowId: row.id,
        batch: key,
        route: decision.route,
        predicted,
        finalCategory: final,
        confidence: isAi ? state.confidence : null,
        reviewed,
        correct: isGold ? final === label?.name : null,
        correctEveryday: isGold ? everyday(final) === everyday(label?.name ?? null) : null,
        matchesTrueLabel: label === null ? null : !wrongEveryday,
        predictedCorrect: isGold ? everyday(predicted) === everyday(label?.name ?? null) : null,
        gold: isGold,
        goldLabel: isGold ? (label?.name ?? null) : null,
        goldScored: isGold ? everyday(label?.name ?? null) : null,
        labelApplied,
        propagated,
      });
      batchEntries.push({
        normalizedDescription: normalizeMerchant(row.description),
        kind: (readState.get(ws, row.id) as State).kind,
        everyday: everyday(final),
        unreviewedWrong: !reviewed && wrongEveryday,
      });
    }
    history.push(...batchEntries);

    // A row still uncategorized here (no AI answer and no true label that
    // could be applied) is recorded as it is. Left in the copy, it would go
    // to the AI again with every later batch and be decided with history
    // from its future, so it leaves the stream.
    const dropUncategorized = db.prepare(
      "DELETE FROM transactions WHERE workspace_id = ? AND id = ? AND category_id IS NULL AND kind IN ('expense', 'income')"
    );
    db.transaction(() => {
      for (const row of batch) dropUncategorized.run(ws, row.id);
    })();

    // Rules the maintainer would have created while reviewing this batch.
    for (let i = pendingRules.length - 1; i >= 0; i--) {
      const rule = pendingRules[i];
      const hit = batch.some((row) =>
        ruleMatches(rule, {
          merchantKey: normalizeMerchant(row.description),
          chargedAmount: row.charged_amount,
          date: row.date,
        })
      );
      if (!hit) continue;
      const raw = ruleRows.get(rule.id);
      if (raw) insertRule(raw);
      pendingRules.splice(i, 1);
    }
  }

  return out;
}
