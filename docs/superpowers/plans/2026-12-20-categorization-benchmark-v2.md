# Categorization benchmark v2 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Every implementer and reviewer subagent runs on **Claude Opus 5.5 (`model: "opus"`) at medium effort**, the maintainer's request. Steps use checkbox (`- [ ]`) syntax for tracking. Tasks marked **[controller]** read private data or run the local model for a long time: the controlling session does them itself, never a subagent.

**Goal:** Measure the categorizer on bank and card gold rows, choose a review threshold per predicted category, keep trip-only categories away from the AI, and replay the full pipeline month by month.

**Architecture:** Extends the v1 benchmark on branch `feat/categorization-benchmark` (worktree `.claude/worktrees/categorization-benchmark`). Pure math in `src/lib/categorization-eval/`, database-touching eval code in `src/server/eval/`, CLIs in `scripts/`. Trip versions get a column, a pure mapping module in `src/lib/trips/`, and hooks in the categorization pipeline and the shared decision code.

**Tech Stack:** TypeScript (strict), Node `--test` with `--experimental-transform-types`, better-sqlite3, Next.js 16 App Router, next-intl, Ollama `qwen3.8:27b`.

**Spec:** `docs/superpowers/specs/2026-12-20-categorization-benchmark-v2-design.md` (read it with this plan). v1 spec: `docs/superpowers/specs/2026-12-19-categorization-prompt-eval-design.md`.

## Global Constraints

- No em dashes anywhere (code, comments, docs, commit messages).
- `import "server-only"` at the top of every new file in `src/server/`.
- Every query filters by `workspace_id`.
- Tests use synthetic rows only. No test reads `/data/` or `/transactions/`. No real merchant, trip name, amount or id in any tracked file, commit message or plan.
- Private outputs (gold files, exclusions, conventions, runs, replays, reports) live in `data/eval/` (gitignored).
- KPIs exactly as v1: cost $=r\cdot\text{ReviewRate}+\lambda\cdot\text{SilentErrorRate}$, $r=1$, $\lambda=10$ for decisions, sensitivity at $\lambda\in\{3,10,30\}$; Brier with $p(c)=(c-0.5)/7$; category-balanced weights with categories under 5 rows pooled as `rare`; paired bootstrap over rows (95%); McNemar cross-check.
- Benchmark settings: batch 50, `num_ctx` 8192, 3 repeats with shared seeds. No V5, no V6.
- Shrinkage grid $m\in\{0,2,5,10,20,50,\infty\}$; per-category review rule: review when $\text{conf}\le t_c$, $t_c\in\{0..7\}$.
- New user-facing strings go in both `src/i18n/messages/en.json` and `he.json`.
- New migration bumps `APP_SCHEMA_VERSION` in `src/lib/phone-sync/schema-version.ts`.
- Conventional commits, one logical change each, body says what and why, ending with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Test commands: `npm run test:eval` (eval), `npm run test:logic` (pipeline, trips), `npm run test:phone-sync` (decision code is shared with the phone), `npm run lint`.

## Review Focus

1. **Card refunds** (positive `charged_amount` on a card row): V2 must render `refund`, never `in`, and scoring must not treat the sign as a different category.
2. **A gold label that is a trip version on a row that is not a trip member** (a manual label): AI scoring maps it to its everyday category regardless of membership.
3. **Deleting an everyday category that has a trip version**: `trip_version_of` becomes NULL and the leaf behaves as an ordinary category (shown to the AI again, never remapped).
4. **The AI provider failing or returning nothing in a replay batch**: rows with no confidence count as reviewed (production's `confidence == null` rule), never as silent accepts.
5. **An invalid or missing prediction under a per-category policy**: it has no predicted category, so it is always reviewed and never enters a category's cell counts as an accept.

---

## Part 1: gold set v2 and the AI-only benchmark

### Task 1: Gold set v2 loader

**Files:**
- Modify: `src/server/eval/gold-set.ts`
- Modify: `scripts/eval-categorization.mjs` (gold loading near line 275, flag parsing in `scripts/eval/cli-support.mjs`)
- Test: `scripts/test-categorization-eval-runner.mjs` (gold-set tests), `scripts/test-categorization-eval-cli.mjs`

**Interfaces:**
- Produces: `loadGoldSet(opts: { workspaceId: number; until: string; providers: string[]; excludeIds: number[]; leumiInfo?: Map<number,string>; ids?: number[]; meta?: Map<number, { weight: number; stratum: string }> })`. When `ids` is given the provider and `until` filters are skipped for those rows and only those ids load (still workspace, completed, categorized, not transfer). `GoldRow` gains `source: "bank" | "card"` (from `src/lib/transaction-source-types.ts`) and `weight: number` (1 for bank, `meta.weight` for card) and `stratum: string | null`.
- Produces: CLI flag `--gold v1|v2` (default `v1`). `v2` = bank rows as v1 plus ids from `<out>/card-gold/sample.json` (`rows` keys, with `weight` and `stratum`), minus `<out>/gold-exclusions.json` and `<out>/card-gold/exclusions.json` (`{ "ids": number[] }`).

- [ ] **Step 1: Write failing tests** `loadGoldSet loads an explicit id list with weights` (synthetic DB with 2 bank rows and 3 card rows; ids = 2 card rows; expect 2 rows, `source === "card"`, weights from meta) and `--gold v2 merges bank rows and the card sample minus both exclusion lists` (temp out dir with fake sample and exclusions; expect the union count).
- [ ] **Step 2: Run** `npm run test:eval` and confirm both fail.
- [ ] **Step 3: Implement** the options above. Missing `card-gold/sample.json` with `--gold v2` is a usage error naming the file.
- [ ] **Step 4: Run** `npm run test:eval`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: load bank and sampled card rows as gold set v2`.

### Task 2: Exclusions from a trip

**Files:**
- Create: `scripts/eval-card-exclusions.mjs`
- Modify: `package.json` (script `eval:exclusions`)
- Test: `scripts/test-categorization-eval-cli.mjs`

**Interfaces:**
- Consumes: `getTransactionTripInfo(workspaceId, ids)` from `src/server/db/queries/trips.ts`.
- Produces: `npm run eval:exclusions -- --trip <tripId> [--add <rowId> ...] [--workspace Personal]` writes `<out>/card-gold/exclusions.json` as `{ "ids": number[], "tripId": number, "added": number[] }`: every sampled card row that is a member of that trip (any reason) plus `--add` ids. It prints only counts.

- [ ] **Step 1: Write failing test** `eval:exclusions writes members of the given trip plus added ids` (synthetic DB: one confirmed trip with a foreign currency, two foreign rows during it, one domestic row; sample holds all three; `--add` the domestic id; expect 3 ids, and expect no row of another trip).
- [ ] **Step 2: Run** `npm run test:eval`, confirm FAIL.
- [ ] **Step 3: Implement.** Never print descriptions or the trip name.
- [ ] **Step 4: Run** `npm run test:eval`, PASS.
- [ ] **Step 5: Commit** `feat: exclude one trip's rows from the card gold set`.

### Task 3: Trip versions hidden from the AI and mapped for scoring

**Files:**
- Create: `src/server/eval/trip-versions.ts`
- Modify: `src/server/eval/runner.ts` (`categoryList`, the scoring of `correct`)
- Test: `scripts/test-categorization-eval-runner.mjs`

**Interfaces:**
- Produces: `loadTripVersions(workspaceId: number): Map<string, string>` (trip version name to everyday name). Source: the `categories.trip_version_of` column when it exists (Task 9); until then, leaves named `Trip <X>` whose `<X>` is an expense leaf of the workspace.
- Produces: `scoringLabel(name: string, versions: Map<string,string>): string`.
- Runner: trip versions are removed from the category list for every variant; `correct` compares `scoringLabel(predicted)` with `scoringLabel(gold)`; `RowResult.gold` keeps the stored label and a new `RowResult.goldScored` holds the mapped one.

- [ ] **Step 1: Write failing tests** `trip versions are not sent to the AI` (assert the rendered system prompt of a fake-provider run contains "Restaurants" and not "Trip Restaurants") and `a gold trip version scores as its everyday category` (gold "Trip Restaurants", prediction "Restaurants", expect `correct === true`, including a row that is not a trip member).
- [ ] **Step 2: Run** `npm run test:eval`, FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm run test:eval`, PASS.
- [ ] **Step 5: Commit** `feat: hide trip versions from the AI in the benchmark and score them as everyday categories`.

### Task 4: V2 for cards, source in rows and reports, split v2

**Files:**
- Modify: `src/server/ai/prompt-render.ts` (`renderTransactionLine`), `src/lib/categorization-eval/types.ts`, `src/lib/categorization-eval/report.ts`, `scripts/eval-categorization.mjs` (`loadSplit`)
- Test: `scripts/test-categorization-eval-prompt.mjs`, `scripts/test-categorization-eval-report.mjs`, `scripts/test-categorization-eval-cli.mjs`

**Interfaces:**
- `renderTransactionLine` with `includeDirection` and `txn.source.kind === "card"`: `-120.00 ILS (purchase)` for a negative amount, `35.00 ILS (refund)` for a positive one. Bank rows unchanged (`(out)` / `(in)`).
- `RowResult` gains `source: "bank" | "card"`, `weight: number`, `goldScored: string` (from Task 3).
- Report: every KPI block also per `source`; for card rows an extra row-weighted accuracy and silent-error rate using `weight`, labelled "card mix (sampling-weighted)".
- Split: with `--gold v2` the split file is `<out>/split-v2.json` (created by `hybridSplit` on first use, then reused); v1 keeps `split.json`.

- [ ] **Step 1: Write failing tests**: `V2 renders a card refund as refund` (positive card amount gives `(refund)`, never `(in)`); `report gives KPIs per source and a sampling-weighted card line`; `gold v2 uses split-v2.json and leaves split.json untouched`.
- [ ] **Step 2: Run** `npm run test:eval`, FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm run test:eval`, PASS.
- [ ] **Step 5: Commit** `feat: card direction in V2, per-source reports and a v2 split`.

### Task 5: Conventions v2 [controller]

**Files:**
- Create: `scripts/eval/check-conventions.mjs` (tracked), `scripts/test-categorization-eval-conventions.mjs` (tracked)
- Create: `data/eval/conventions-v2.json` (private, not committed)

**Interfaces:**
- Produces: `checkConventions(conventions: Record<string,string>, aiCategoryNames: string[]): { missing: string[]; unknown: string[] }`. The benchmark refuses V4 with `--gold v2` when either list is non-empty.

- [ ] **Step 1 (subagent): Write failing test** `checkConventions reports missing and unknown categories` (synthetic: names `["Groceries","Restaurants"]`, conventions `{ "Groceries": "…", "Pets": "…" }` gives `missing ["Restaurants"]`, `unknown ["Pets"]`). Run `npm run test:eval`, FAIL; implement; PASS; wire the refusal into `scripts/eval-categorization.mjs`, make it read `--conventions-file` default `<out>/conventions-v2.json` with `--gold v2`, and add a boolean flag `--check-conventions` that loads the gold set and categories, runs the check, prints the two lists and exits without model calls (test: `--check-conventions exits 0 with full coverage and 2 with a gap`); commit `feat: check that V4 conventions cover every category`.
- [ ] **Step 2 (controller): Write `data/eval/conventions-v2.json`** from tune rows of split v2 only: one or more household-convention sentences for **every** category in the AI list (expense, income, and V8's signed categories), starting from `data/eval/conventions-draft-2026-12-19.json`, adding the card review's conventions and the bank labels' (securities sales, bank fees, Travel as car rental and agencies only, bars as Restaurants, bakeries and pastry stands as Coffee & Cafes, merchant sector tags that are wrong). Each sentence must agree with the tune labels.
- [ ] **Step 3 (controller): Run** `npm run eval:categorization -- --gold v2 --variant V4 --check-conventions`. Expected: exit 0, both lists empty.

### Task 6: AI-only tune runs [controller]

- [ ] **Step 1: Baseline and singles on tune:** `npm run eval:categorization -- --gold v2 --halves tune --leumi-file <leumi export> --variant V0 --variant V1 --variant V2 --variant V3 --variant V4 --variant V7 --variant V8 --runs 3`. Expected: no truncated calls, no resource-limited rows.
- [ ] **Step 2: Combinations on tune:** same flags with `--variant V1+V4+V8 --variant V1+V3+V4+V8 --variant V2+V3+V4+V8 --variant V1+V2+V3+V4+V8 --variant V0 --runs 3`.
- [ ] **Step 2b: Extra combinations:** sweep steps 1 and 2 first (`npm run eval:sweep -- <run-ids>`). For every single variant that beats V0 on v2 tune under the v1 winning rule and is in none of the step 2 combinations (for example V7, or V2 if cards change its effect), run `V1+V4+V8+<that variant>` on tune with the same flags, `--runs 3`, and a V0 in the same run.
- [ ] **Step 3: Sweep:** `npm run eval:sweep -- <run-ids>` over steps 1, 2 and 2b. Choose the final variant by the v1 winning rule; ties go to fewer switches.
- [ ] **Step 4:** Record the choice and the run ids in `data/eval/benchmark-v2-notes.md` (private).

### Task 7: Per-category thresholds

**Files:**
- Create: `src/lib/categorization-eval/class-thresholds.ts`
- Modify: `scripts/eval-sweep.mjs` (flag `--per-class`), `src/lib/categorization-eval/report.ts` (per-category table and comparison)
- Test: `scripts/test-categorization-eval-thresholds.mjs`

**Interfaces:**
- Produces, all pure:
  - `type ClassPolicy = { global: number; byClass: Record<string, number>; m: number }` (`m` is `Infinity` for global only).
  - `fitClassPolicy(rows: RowResult[], weights: number[], opts: { lambda: number; r: number; m: number }): ClassPolicy`
  - `policyReviews(row: RowResult, policy: ClassPolicy): boolean` (invalid or null prediction: always `true`)
  - `policyCost(rows: RowResult[], weights: number[], policy: ClassPolicy, lambda: number): number` (same unit as v1 cost)
  - `chooseStrength(rows: RowResult[], weights: number[], opts: { lambda: number; r: number; grid: number[]; folds: number }): { m: number; cvCost: Record<string, number> }`, folds grouped by `normalizedDescription`, default `folds = 5`, grid from Global Constraints.
  - `clopperPearsonUpper(errors: number, n: number, alpha = 0.05): number`
  - `tierOf(stats: { upper: number; pointByT: number[] }): "reliable" | "normal" | "unreliable"` with the spec's cut-offs (upper below 0.05; point above 0.10 at every $t_c<7$).
- Algorithm (not determined by the signatures): cell counts $n_{c,k}, e_{c,k}$ per predicted category and confidence, weighted by `weights` (card sampling weights normalized to the card share); pooled rate $\bar p_k$ over all categories, with levels holding fewer than 20 weighted rows pooled into bands $\{1..4\}$ and $\{6,7\}$; posterior $\hat p_{c,k}=(e_{c,k}+m\bar p_k)/(n_{c,k}+m)$; $t_c=\arg\min_t \sum_{k\le t} n_{c,k}r+\sum_{k>t} n_{c,k}\lambda\hat p_{c,k}$, ties to the lower $t$; categories with no rows get `global` (the v1 $t^\*$ on the same rows).
- Sweep `--per-class`: fits on tune with `chooseStrength`, applies to test, and reports per category (tune and test n, accuracy, $t_c$, review rate, silent errors, Clopper-Pearson upper bound, tier) plus the paired bootstrap of per-row cost, global $t^\*$ vs per-category, on test, and the spec's decision.

- [ ] **Step 1: Write failing tests**:
  - `a reliable category gets a lower threshold`: category A, 40 rows at confidence 5 all correct; category B, 40 rows at confidence 5 with 20 wrong; `m = 0`; expect `byClass.A <= 4` and `byClass.B >= 5`.
  - `infinite strength reproduces the global threshold`: any rows, `m = Infinity`, every `byClass` value equals `global`.
  - `a category with two rows is pulled to the global threshold at m = 20`.
  - `invalid predictions are always reviewed`.
  - `clopperPearsonUpper(0, 10)` is about `0.3085` (to 3 decimals) and `clopperPearsonUpper(5, 10)` about `0.8130`.
  - `chooseStrength never puts a description in its own fold's training rows`.
  - `policyCost with every t_c equal to t equals v1 summarize().cost at t`.
- [ ] **Step 2: Run** `npm run test:eval`, FAIL.
- [ ] **Step 3: Implement** `class-thresholds.ts`, then the sweep flag and report table.
- [ ] **Step 4: Run** `npm run test:eval` and `npm run lint`, PASS.
- [ ] **Step 5: Commit** `feat: per-category review thresholds by empirical-Bayes shrinkage`.

### Task 8: Test run and report [controller]

- [ ] **Step 1:** `npm run eval:categorization -- --gold v2 --halves test --leumi-file <leumi export> --variant V0 --variant <final> --runs 3`.
- [ ] **Step 2:** `npm run eval:sweep -- <tune-run> <test-run> --per-class --tstar-from <tune-run>`.
- [ ] **Step 3:** Write `data/eval/categorization-benchmark-v2-report-<date>.md` (private): headline table (V0 vs final, at $t=4$, global $t^\*$, per-category), per-source results, per-category table with tiers, recommendation, confidence levels.

## Part 2: trip versions in production

### Task 9: `trip_version_of` column

**Files:**
- Create: `src/server/db/migrations/030_trip_versions.sql`
- Modify: `src/lib/phone-sync/schema-version.ts` (`APP_SCHEMA_VERSION = "030_trip_versions.sql"`), `src/server/db/queries/categories.ts` (`Category.tripVersionOf: number | null`, selected by every getter), `src/lib/types.ts` if `Category` lives there, `src/server/eval/trip-versions.ts` (read the column)
- Test: `scripts/test-trips-db.mjs`

**Interfaces:**
- Migration: `ALTER TABLE categories ADD COLUMN trip_version_of INTEGER REFERENCES categories(id) ON DELETE SET NULL;` then an `UPDATE` that links, per workspace, an expense leaf named `'Trip ' || x.name` under a parent to the expense leaf `x` of the same workspace.
- Produces: `setTripVersionOf(workspaceId: number, id: number, everydayId: number | null): { ok: true } | { ok: false; reason: "not-leaf" | "not-expense" | "already-has-version" | "self" | "not-found" }`.

- [ ] **Step 1: Write failing tests** `migration links Trip X to X by name`, `deleting the everyday category clears trip_version_of`, `setTripVersionOf refuses a second trip version for the same everyday category`.
- [ ] **Step 2: Run** `npm run test:logic`, FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm run test:logic` and `npm run test:phone-sync` (the schema-version test), PASS.
- [ ] **Step 5: Commit** `feat: link trip-only categories to their everyday category`.

### Task 10: Pure trip-version mapping

**Files:**
- Create: `src/lib/trips/trip-versions.ts`
- Test: `scripts/test-trips.mjs`

**Interfaces:**
- Produces: `type TripVersionIndex = { versionOf: Map<number, number>; everydayToVersion: Map<number, number> }`, `buildTripVersionIndex(categories: Array<{ id: number; tripVersionOf: number | null }>): TripVersionIndex`, `everydayCategoryId(id: number, index): number`, `mappedCategoryId(id: number, isTripMember: boolean, index): number` (member: everyday to version; not member: version to everyday; anything else unchanged).

- [ ] **Step 1: Write failing tests** for the four cases of `mappedCategoryId` and for `everydayCategoryId` on a version, an everyday leaf and an unrelated leaf.
- [ ] **Step 2: Run** `npm run test:logic`, FAIL. **Step 3: Implement.** **Step 4: Run**, PASS.
- [ ] **Step 5: Commit** `feat: map categories to and from their trip versions`.

### Task 11: Pipeline and learning use everyday categories

**Files:**
- Modify: `src/server/sync/categorization.ts` (category list sent to the AI; mapping after each route), `src/app/api/categorize/apply/route.ts` (same mapping for applied AI results), `src/server/lib/category-decisions.ts` (`applyCategoryDecision`, `approveCategory`: memory and correction log store `everydayCategoryId`), `src/server/sync/description-history.ts` (`queryCategorizedDescriptionCounts` counts trip versions as everyday)
- Test: `scripts/test-transaction-ai-logic.mjs`, `scripts/test-trips-db.mjs`

**Interfaces:**
- Consumes: Task 10, `resolveTripMembership` via the trips queries.
- Behaviour: trip versions never appear in the AI prompt; after a route decides, `mappedCategoryId(decided, isMember)`; the deciding route, source and confidence are kept; learning writes the everyday id.

- [ ] **Step 1: Write failing tests**: `AI prompt omits trip versions`; `a memory hit on a trip member lands on the trip version`; `a correction to a trip version teaches merchant memory the everyday category`; `history vote counts trip versions as their everyday category`.
- [ ] **Step 2: Run** `npm run test:logic`, FAIL. **Step 3: Implement.** **Step 4: Run** `npm run test:logic` and `npm run test:phone-sync`, PASS.
- [ ] **Step 5: Commit** `feat: the AI picks everyday categories and trip members map to trip versions`.

### Task 12: Re-map on trip changes; trip logic by parent

**Files:**
- Create: `src/server/trips/remap.ts`
- Modify: trip routes in `src/app/api/trips/route.ts`, `src/app/api/trips/[id]/`, `src/app/api/trips/assignments/` (call remap after a successful write); `src/lib/trips/membership.ts` and `src/lib/trips/prompt.ts` (travel category = leaf under the `Trips & Travel` parent, passed in as a flag on `MembershipTransaction` instead of `TRAVEL_CATEGORY_NAMES`); `src/server/db/queries/trips.ts` (`loadTripTransactions` sets the flag)
- Test: `scripts/test-trips-db.mjs`, `scripts/test-trips.mjs`

**Interfaces:**
- Produces: `remapTripVersions(workspaceId: number, transactionIds?: number[]): { moved: number }`. Moves only between an everyday category and its own version, leaves `category_decided_at` and `category_source` unchanged.

- [ ] **Step 1: Write failing tests**: `confirming a trip moves its members to trip versions`; `deleting a trip moves them back`; `remap never touches a row whose category has no trip version`; `a trip version counts as a travel category for the needs-a-trip queue`.
- [ ] **Step 2: Run** `npm run test:logic`, FAIL. **Step 3: Implement.** **Step 4: Run**, PASS.
- [ ] **Step 5: Commit** `feat: re-map trip versions when trips change`.

### Task 13: Settings "Trip version of"

**Files:**
- Modify: `src/app/api/categories/[id]/route.ts` (PATCH accepts `tripVersionOf: number | null`, calls `setTripVersionOf`), the category edit dialog under `src/components/settings/` (select of everyday expense leaves, shown for leaves under a parent), `src/i18n/messages/en.json`, `src/i18n/messages/he.json`
- Test: `scripts/test-trips-db.mjs` (route-level handler test if the repo has the pattern; else the query test from Task 9 covers it)

- [ ] **Step 1: Write failing test** `PATCH tripVersionOf links and unlinks` (or the nearest handler-level test the repo supports).
- [ ] **Step 2: Implement** route, dialog and strings (en: "Trip version of", "None"; he: "גרסת טיול של", "ללא").
- [ ] **Step 3: Run** `npm run test:logic` and `npm run lint`, PASS. Run the app with a demo workspace (`npm run seed:demo`, `npm run dev`) and check the dialog in English and Hebrew.
- [ ] **Step 4: Commit** `feat: choose a category's trip version in settings`.

## Part 3: full-pipeline replay

### Task 14: Benchmark-only options on the pipeline

**Files:**
- Modify: `src/server/sync/categorization.ts`
- Test: `scripts/test-transaction-ai-logic.mjs`

**Interfaces:**
- Produces: a 5th optional parameter `options?: { aiProvider?: AIProvider; promptVariant?: PromptVariant; reviewPolicy?: (categoryName: string, confidence: number | null) => boolean }` on `categorizeWorkspaceTransactions`. Defaults reproduce today exactly (`createAIProvider()`, the production prompt, `confidence == null || confidence <= LOW_CONFIDENCE_MAX`). `promptVariant` reaches the prompt builder the way `src/server/eval/runner.ts` passes it.

- [ ] **Step 1: Write failing tests**: `default options keep needsReview at LOW_CONFIDENCE_MAX`; `a review policy decides needsReview`; `an injected provider is used and a null confidence is reviewed`.
- [ ] **Step 2: Run** `npm run test:logic`, FAIL. **Step 3: Implement.** **Step 4: Run** `npm run test:logic`, PASS.
- [ ] **Step 5: Commit** `feat: let the benchmark inject a provider, prompt variant and review policy`.

### Task 15: Replay engine

**Files:**
- Create: `src/server/eval/replay.ts`
- Test: `scripts/test-categorization-eval-replay.mjs`

**Interfaces:**
- Consumes: Task 14 options, `applyCategoryDecision`, `approveCategory`, the diagnostic sink events (`route`, `reason`), `copyDatabaseReadOnly` pattern from `scripts/eval/cli-support.mjs`.
- Produces: `runReplay(opts: { dbPath: string; workspaceId: number; excludeIds: number[]; goldLabels: Map<number, string>; variant: PromptVariant; policy: ClassPolicy; provider: AIProvider }): Promise<ReplayRow[]>` with `ReplayRow = { rowId: number; batch: string; route: "rule" | "memory" | "database" | "ai"; predicted: string | null; finalCategory: string; confidence: number | null; reviewed: boolean; correct: boolean | null; gold: boolean; propagated: boolean }`.
- Algorithm (spec part 4): work on a temp copy; snapshot the workspace's transactions, then delete them and its `merchant_categories`, `category_corrections` and `categorization_rules`; batches = provider by calendar month in date order; insert a batch uncategorized; run the pipeline; for each AI row apply `policy`: reviewed rows get the true label (wrong: `applyCategoryDecision` with learning; right: `approveCategory`); unreviewed rows keep the answer; rules re-enter right after the batch holding their first match; `propagated` is true when a history-vote decision was wrong and its majority included an unreviewed wrong row. True label: gold label for gold rows, stored category otherwise; `correct` is null for non-gold rows.

- [ ] **Step 1: Write failing tests** (synthetic DB, fake provider):
  - `each batch only sees earlier rows` (a description first seen in month 3 cannot be decided by memory in month 2).
  - `a reviewed wrong AI answer teaches memory and the next month's row is a memory hit`.
  - `an unreviewed wrong answer propagates through the history vote` (5 unreviewed wrong rows, then a 6th decided by `database` and marked `propagated`).
  - `a rule activates after the batch with its first match`.
  - `excluded rows never enter the stream`.
  - `a provider error leaves rows reviewed`.
- [ ] **Step 2: Run** `npm run test:eval`, FAIL. **Step 3: Implement.** **Step 4: Run** `npm run test:eval`, PASS.
- [ ] **Step 5: Commit** `feat: replay the full categorization pipeline month by month`.

### Task 16: Replay command and report

**Files:**
- Create: `scripts/eval-replay.mjs`, `src/lib/categorization-eval/replay-report.ts`
- Modify: `package.json` (`eval:replay`)
- Test: `scripts/test-categorization-eval-replay.mjs`

**Interfaces:**
- Produces: `npm run eval:replay -- --gold v2 --variant <id> --policy global:<t> | per-class:<sweep-run-id> [--runs 1]`, writing `<out>/replays/<run-id>/rows.jsonl`, `report.md`, `report.json`, `view.html` (read-only table: date, provider, description, route, final category, confidence, reviewed, correct; filters by route and by wrong-and-unreviewed).
- `summarizeReplay(rows: ReplayRow[], weights: number[], lambda: number)`: share and accuracy per route; cost, review rate and silent-error rate on gold rows (category-balanced, as v1); reviews per month; count of propagated silent errors.

- [ ] **Step 1: Write failing tests** `summarizeReplay gives route shares that sum to 1` and `a replay cost with no history equals the AI-only cost for the same answers`.
- [ ] **Step 2: Run**, FAIL. **Step 3: Implement.** **Step 4: Run** `npm run test:eval` and `npm run lint`, PASS.
- [ ] **Step 5: Commit** `feat: add the replay command, report and read-only view`.

### Task 17: Replay runs and final report [controller]

- [ ] **Step 1:** `npm run eval:replay -- --gold v2 --variant <final> --policy global:4`, then `--policy global:<t*>`, then `--policy per-class:<sweep-run-id>`.
- [ ] **Step 2:** Add a replay section to the private v2 report: per-route shares and accuracy, KPIs per policy, reviews per month, propagated errors, and the recommendation (threshold policy and prompt to ship).
- [ ] **Step 3:** Tell the maintainer the APK needs rebuilding (`npm run mobile:apk`): Tasks 9 to 13 touch a migration, `category-decisions.ts`, i18n and shared UI.
