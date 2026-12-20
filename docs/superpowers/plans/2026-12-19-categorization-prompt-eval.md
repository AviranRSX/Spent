# Categorization Prompt Benchmark Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `npm run eval:categorization` and `npm run eval:sweep`, which score AI categorization prompt variants on a frozen gold set of labeled bank rows, and fix the two input gaps (Hapoalim repetition in the prompt, Leumi `מידע נוסף` never imported).

**Architecture:** Pure, node-testable logic (prompt rendering, metrics, split, retrieval, Leumi matching, resource limits) lives in small modules with unit tests on synthetic rows. A thin server layer loads the gold set from SQLite and drives the real provider in batches. Two scripts glue it together and write everything to the gitignored `data/eval/`. Experiments (Task 12) run after the code exists; shipping a winner (Task 13) needs the maintainer's decision.

**Tech Stack:** TypeScript (strict), Node `node --test` with `--conditions react-server --experimental-transform-types`, better-sqlite3, Ollama HTTP API, `nvidia-smi`.

**Spec:** `docs/superpowers/specs/2026-12-19-categorization-prompt-eval-design.md` (read it first; this plan argues from it).

## Global Constraints

- Never change the stored `description` or anything else in the dedup hash (`src/server/lib/dedup.ts`). Hapoalim cleanup happens in prompt rendering only.
- Never change merchant-memory or history keys.
- No real data in tracked files: tests use synthetic rows (`scripts/import-workbook-test-helpers.mjs` builders or inline invented values). New tests must not read `/data/` or `/transactions/`. Runtime outputs go to `data/eval/` (gitignored, verify with `git check-ignore`).
- The benchmark only reads the database. It never writes to `data/spent.db`.
- `import "server-only"` at the top of every new file in `src/server/`. Pure modules in `src/lib/` must not import from `src/server/`.
- No em dashes in code, comments, docs or commits. Conventional commits, each ending with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- KPI constants: `r = 1`, `λ = 10` (sensitivity at 3, 10, 30), review when confidence `c <= t`, production `t = 4` (`LOW_CONFIDENCE_MAX`), Brier mapping `p(c) = (c - 0.5) / 7`, invalid answer = wrong with `c = 1`, rare pooling threshold `5` rows.
- Production behaviour unchanged unless a task says so: Ollama `temperature: 0`, `num_ctx: 8192`, batch size 50, prompt text identical for variant V0.
- Default provider and model: the workspace's configured ones (today Ollama `qwen3.8:27b`). A cloud provider only via an explicit flag.
- Resource limits: offload (`size_vram < size`), VRAM used > 95%, free RAM < 8 GB. Sampler interval 2 s.
- Verification for every task: the task's tests pass, `npm run lint` passes, and the existing suites it touches still pass.

## Review Focus

1. A Leumi row whose `הערה` and `מידע נוסף` are both empty must get `memo: undefined`, not `""` or `" · "` (Task 1 test).
2. Re-importing a file must fill a stored empty memo but never overwrite a non-empty memo, and must not touch any other column (Task 1 test).
3. A model answer with a missing index, a duplicate index, an out-of-range index or a category not in the list must count as an invalid answer (wrong, `c = 1`), never crash the run or shift other rows' answers (Task 9 test).
4. A batch that throws (Ollama down, HTTP 500, timeout) must mark its rows invalid with the error recorded and let the run continue; the report shows the count (Task 9 test).
5. A machine without `nvidia-smi` must still run, with the guard on RAM and Ollama placement only and a warning in the report (Task 8 test).

## File Structure

| File | Responsibility |
|---|---|
| `src/lib/imports/xlsx-parser.js` (modify) | Leumi: read `מידע נוסף` into `memo` |
| `src/server/db/queries/transactions.ts` (modify) | Upsert fills an empty stored memo |
| `src/server/ai/types.ts` (modify) | New optional transaction fields, sampling options, usage callback |
| `src/server/ai/prompt-render.ts` (create) | Transaction line rendering, Hapoalim segment dedup, render options |
| `src/server/ai/prompts.ts` (modify) | Use the renderer; accept a `PromptVariantOptions` |
| `src/server/ai/providers/ollama.ts`, `claude.ts`, `openai.ts` (modify) | Honour sampling options; Ollama reports `prompt_eval_count` |
| `src/server/ai/prompt-variants.ts` (create) | Registry of variants V0 to V8 |
| `src/lib/categorization-eval/metrics.ts` (create) | Weights, cost, Brier, AUROC, reliability, threshold sweep, paired tests |
| `src/lib/categorization-eval/split.ts` (create) | Hybrid tune/test split |
| `src/lib/categorization-eval/leumi-info.ts` (create) | Match Leumi file rows to stored rows |
| `src/lib/categorization-eval/retrieval.ts` (create) | Character n-gram similarity, leave-one-description-out examples |
| `src/lib/categorization-eval/consistency.ts` (create) | Majority vote and agreement confidence (V6) |
| `src/lib/categorization-eval/resource-guard.ts` (create) | Limit checks and step-down order |
| `src/lib/categorization-eval/types.ts` (create) | Shared eval types |
| `src/server/eval/gold-set.ts` (create) | Load the gold set from the database |
| `src/server/eval/runner.ts` (create) | Batch, call the provider, collect `RowResult`s |
| `scripts/eval/resource-sampler.mjs` (create) | `nvidia-smi`, `os.freemem()`, Ollama `/api/ps` |
| `scripts/eval-categorization.mjs` (create) | CLI: run variants, write run folder |
| `scripts/eval-sweep.mjs` (create) | CLI: threshold and λ sweep from saved rows, report |
| `scripts/test-categorization-eval-*.mjs` (create) | Unit tests for the above |
| `package.json` (modify) | `eval:categorization`, `eval:sweep`, `test:eval` |

---

### Task 1: Leumi `מידע נוסף` and memo backfill on re-import

**Files:**
- Modify: `src/lib/imports/xlsx-parser.js` (`LEUMI_COLUMN_HEADERS`, `parseLeumiBankAccount`)
- Modify: `src/server/db/queries/transactions.ts` (the `ON CONFLICT ... DO UPDATE SET` of `insertStmt` in `insertTransactions`)
- Test: `scripts/test-import-parsers.mjs` (add), `scripts/test-import-memo-backfill.mjs` (create; add to `test:import-orchestration` in `package.json`)

**Interfaces:**
- Produces: Leumi parsed rows carry `memo = join(" · ", nonEmpty([הערה, מידע נוסף]))` or `undefined`.

- [ ] **Step 1: Write the failing parser tests** in `scripts/test-import-parsers.mjs`:
  - `leumi workbook reads מידע נוסף into memo`: parse `buildLeumiWorkbook()`; the `הוראת קבע` row has `memo === "העברה ל: משכיר לדוגמה"`; the `העברת משכורת` row (both columns empty) has `memo === undefined`.
  - `leumi workbook joins הערה and מידע נוסף`: a workbook built like `buildLeumiWorkbook` with `הערה = "הערה לדוגמה"` and `מידע נוסף = "פרט לדוגמה"` gives `memo === "הערה לדוגמה · פרט לדוגמה"`. Add an optional rows parameter to `buildLeumiWorkbook` if needed.
  - `leumi html export memo is unchanged`: `buildLeumiHtml()` rows keep today's memo values.
- [ ] **Step 2: Run** `node --test scripts/test-import-parsers.mjs`. Expected: the two new workbook tests FAIL.
- [ ] **Step 3: Implement**: add `info: ["מידע נוסף"]` to `LEUMI_COLUMN_HEADERS` (not required by `leumiColumns`), and set `memo` with the existing `normalizeDescription([note, info]) || undefined` helper. It already joins non-empty parts with ` · `; confirm by reading it.
- [ ] **Step 4: Write the failing backfill test** `scripts/test-import-memo-backfill.mjs` (temp `SPENT_DATA_DIR` pattern from `scripts/test-real-estate-db.mjs`):
  - `re-import fills an empty stored memo`: insert one synthetic Leumi row with `memo: undefined` through `insertTransactions`, insert the same row (same hash) with `memo: "פרט לדוגמה"`; the stored row's memo is `"פרט לדוגמה"`, row count stays 1, and `category_id`, `kind`, `description`, `dedup_hash` are unchanged.
  - `re-import never overwrites a memo`: stored memo `"א"`, incoming `"ב"`; stored stays `"א"`.
- [ ] **Step 5: Run** `npm run test:import-orchestration`. Expected: the backfill tests FAIL.
- [ ] **Step 6: Implement**: add `memo = COALESCE(NULLIF(transactions.memo, ''), excluded.memo)` to the `DO UPDATE SET` list.
- [ ] **Step 7: Run** `npm run test:imports && npm run lint`. Expected: PASS.
- [ ] **Step 8: Commit** `feat: import Leumi extra info into memo and fill empty memos on re-import`.

### Task 2: Prompt line renderer and Hapoalim de-duplication

**Files:**
- Modify: `src/server/ai/types.ts`
- Create: `src/server/ai/prompt-render.ts`
- Modify: `src/server/ai/prompts.ts`
- Test: `scripts/test-categorization-eval-prompt.mjs`

**Interfaces:**
- Produces (types.ts): `TransactionForCategorization` gains optional `signedAmount?: number`, `date?: string` (ISO), `source?: { kind: "bank" | "card"; institution: string }`, `details?: string | null`.
- Produces (prompt-render.ts):
  - `export interface RenderOptions { dedupeSegments: boolean; includeDetails: boolean; includeDirection: boolean; includeSource: boolean; includeDayOfMonth: boolean }`
  - `export const BASELINE_RENDER: RenderOptions` (all `false`)
  - `export function dedupeSegments(description: string, memo?: string | null): { description: string; memo: string | null }`
  - `export function renderTransactionLine(txn: TransactionForCategorization, index: number, opts: RenderOptions): string`
- Produces (prompts.ts): `export interface PromptVariantOptions { render: RenderOptions; confidenceRubric?: "baseline" | "anchored"; examplesByIndex?: Map<number, Array<{ line: string; categoryName: string }>> }` and `buildCategorizationPrompt(..., matchingHistory = [], variant: PromptVariantOptions = { render: BASELINE_RENDER })`.

- [ ] **Step 1: Write the failing tests**:
  - `baseline line is byte-identical to today`: for `{description: "תיאור", amount: -400, currency: "ILS", memo: "פרט"}` at index 0, `renderTransactionLine(txn, 0, BASELINE_RENDER) === '0: "תיאור" | ILS 400.00 | memo: "פרט"'`; also the no-memo form. Plus: `buildCategorizationPrompt` with default variant equals a snapshot string built from today's template for a 2-row, 2-category fixture.
  - `dedupeSegments drops repeated payee`: `"פעולה · לטובת: חברת דוגמה בעמ עבור: חשבון 123 · חברת דוגמה בעמ · חשבון 123"` with memo `"לטובת: חברת דוגמה בעמ עבור: חשבון 123"` gives description `"פעולה · לטובת: חברת דוגמה בעמ עבור: חשבון 123"` and memo `null`.
  - `dedupeSegments ignores RTL marks and spacing`: same as above with `\u200f` and doubled spaces inside the repeats.
  - `dedupeSegments keeps distinct segments`: `"א · ב"`, memo `"ג"` is returned unchanged.
  - `full render`: with all options true, `{description: "הוראת קבע", signedAmount: -400, amount: -400, currency: "ILS", date: "2026-03-01", source: {kind: "bank", institution: "Leumi"}, details: "העברה ל: דוגמה"}` renders `0: "הוראת קבע" | -400.00 ILS (out) | bank: Leumi | day 1 | details: "העברה ל: דוגמה"`.
  - `anchored rubric`: the prompt with `confidenceRubric: "anchored"` contains the line `- A generic description with no details: at most 3.`
- [ ] **Step 2: Run** `node --conditions react-server --experimental-transform-types --test scripts/test-categorization-eval-prompt.mjs`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement** `prompt-render.ts` and wire `buildCategorizationPrompt` to it. Segment comparison uses a normalization that strips `\u200e\u200f`, collapses whitespace and lowercases. A segment is dropped when an earlier kept segment contains it. The memo is dropped when the kept description contains it. When `includeDetails` is false and the memo is not dropped, it renders as today (`| memo: "..."`). `details` renders only when `includeDetails` is true. Examples (V5) render as an `Examples:` block of `"<line>" → <category>` lines directly under each transaction line. The anchored rubric replaces `CONFIDENCE_BLOCK` and adds the generic-description line above.
- [ ] **Step 4: Run** the test, plus `npm run test:logic`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: render categorization prompt lines through options with segment de-duplication`.

### Task 3: Provider sampling options and token usage

**Files:**
- Modify: `src/server/ai/types.ts`, `src/server/ai/providers/ollama.ts`, `src/server/ai/providers/claude.ts`, `src/server/ai/providers/openai.ts`
- Test: `scripts/test-categorization-eval-provider.mjs`

**Interfaces:**
- Produces: `CategorizationOptions` gains `sampling?: { temperature?: number; numCtx?: number; seed?: number }`, `variant?: PromptVariantOptions`, and `onUsage?: (usage: { promptTokens: number | null; outputTokens: number | null; durationMs: number }) => void`.

- [ ] **Step 1: Write the failing tests** with `globalThis.fetch` stubbed:
  - `ollama keeps production defaults`: with no `sampling`, the request body has `options.temperature === 0` and `options.num_ctx === 8192`.
  - `ollama honours sampling`: `{temperature: 0.7, numCtx: 16384, seed: 7}` puts `0.7`, `16384`, `7` in `options`.
  - `ollama reports usage`: a response with `prompt_eval_count: 1234, eval_count: 56` calls `onUsage` with `promptTokens: 1234, outputTokens: 56`.
  - `variant reaches the prompt`: with `variant.render.includeDirection = true` the `user` message contains `(out)` for a negative `signedAmount`.
- [ ] **Step 2: Run** the test. Expected: FAIL.
- [ ] **Step 3: Implement**: Ollama maps `numCtx` to `num_ctx` and passes `seed`. Claude and OpenAI pass `temperature` only and ignore `numCtx`. If a provider's model rejects temperature, leave it out and note that in a comment. All three pass `options.variant` to `buildCategorizationPrompt` and call `onUsage` from the response's usage fields.
- [ ] **Step 4: Run** the test, `npm run test:logic`, `npm run lint`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: let categorization providers take sampling options and report usage`.

### Task 4: Metrics

**Files:**
- Create: `src/lib/categorization-eval/types.ts`, `src/lib/categorization-eval/metrics.ts`
- Test: `scripts/test-categorization-eval-metrics.mjs`

**Interfaces:**
- Produces (types.ts):
  - `export interface RowResult { rowId: number; variant: string; repeat: number; seed: number; half: "tune" | "test"; provider: string; naturalKind: "expense" | "income"; categorySource: "ai" | "user"; normalizedDescription: string; group: string; gold: string; predicted: string | null; confidence: number; agreement: number | null; statedConfidence: number | null; correct: boolean; invalid: boolean; error: string | null; batchIndex: number; truncated: boolean; resourceLimited: boolean; promptTokens: number | null; durationMs: number }`
- Produces (metrics.ts), all pure:
  - `groupOf(category: string, counts: Map<string, number>, rareThreshold = 5): string` (returns `"rare"` when the count is below the threshold)
  - `balancedWeights(rows: Array<{ gold: string }>, rareThreshold = 5): number[]` (sum 1)
  - `brierP(c: number): number` → `(c - 0.5) / 7`
  - `rowCost(row: RowResult, t: number, lambda: number): number` (1 if `c <= t`; `lambda` if `c > t` and not correct; else 0; invalid rows use `c = 1`)
  - `summarize(rows: RowResult[], opts: { t: number; lambda: number; weights: number[] }): Summary` with `cost, brier, accuracy, accuracyByDescription, reviewRate, silentErrorRate, auroc, reliability: Array<{ c: number; n: number; accuracy: number }>, invalidRate`, each weighted except `accuracyByDescription` and `reliability`
  - `sweepThreshold(rows, weights, lambda): Array<{ t: number; cost: number; reviewRate: number; silentErrorRate: number }>` for `t = 1..7`, plus `bestThreshold(sweep): number` (lowest cost, ties to the lower `t`)
  - `pairedBootstrap(a: number[], b: number[], weights: number[], iterations = 2000, seed = 1): { meanDiff: number; low: number; high: number }` (weighted mean of `a - b` resampled over rows)
  - `mcnemarExact(aCorrect: boolean[], bCorrect: boolean[]): { b: number; c: number; pValue: number }`

- [ ] **Step 1: Write the failing tests** with exact values:
  - `brierP`: `brierP(1) ≈ 0.0714`, `brierP(4) === 0.5`, `brierP(7) ≈ 0.9286`.
  - `balancedWeights`: golds `[A,A,A,B]` with `rareThreshold = 1` give `[1/6,1/6,1/6,1/2]`. With `rareThreshold = 5`, golds `[A×6, B×1, C×2]` give A rows `1/12` each and B, C rows (`rare` group, 3 rows) `1/6` each; the sum is 1.
  - `rowCost`: `(c=4, correct) → 1`, `(c=5, wrong, λ=10) → 10`, `(c=7, correct) → 0`, `(invalid, t=4) → 1`.
  - `cost example`: 10 rows equal weight, 1 flagged, 1 wrong at c=6, `t=4, λ=10` gives `cost === 0.1 + 1.0 === 1.1`.
  - `sweepThreshold`: `t=7` gives `reviewRate === 1, cost === 1`.
  - `auroc`: confidences of correct rows `[7,6]` and wrong `[2,6]` give `0.875`.
  - `mcnemarExact`: `b=0, c=6` gives `pValue === 0.03125`.
  - `pairedBootstrap`: identical inputs give `meanDiff === 0`, `low === 0`, `high === 0`.
- [ ] **Step 2: Run** `node --conditions react-server --experimental-transform-types --test scripts/test-categorization-eval-metrics.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement**: AUROC is the Mann-Whitney statistic with ties counted as 0.5. McNemar is the exact two-sided binomial on the discordant pairs. The bootstrap uses a seeded PRNG (mulberry32).
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Add** `"test:eval": "node --conditions react-server --experimental-transform-types --test scripts/test-categorization-eval-*.mjs"` to `package.json`, run `npm run test:eval`, and **commit** `feat: add categorization benchmark metrics`.

### Task 5: Hybrid split

**Files:**
- Create: `src/lib/categorization-eval/split.ts`
- Test: `scripts/test-categorization-eval-split.mjs`

**Interfaces:**
- Produces: `export function hybridSplit(rows: Array<{ id: number; gold: string; normalizedDescription: string; date: string }>): Map<number, "tune" | "test">`

- [ ] **Step 1: Write the failing tests**:
  - `multi-description category splits by description`: category A with descriptions d1 (4 rows), d2 (3), d3 (2), d4 (1). No description appears in both halves, and each half gets 5 A rows (greedy largest-first fills the half with fewer A rows; ties go to tune).
  - `single-description category splits by date`: category M with 5 rows dated Jan to May. The 2 earliest go to tune and the 3 latest to test (`floor(n/2)` to tune).
  - `majority label decides a mixed description`: a description with 3 rows labeled A and 1 labeled B is assigned by A and all 4 rows go to the same half.
  - `deterministic`: two calls on the same input return equal maps.
  - `every category with 2+ rows is in both halves`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** to the rules above. A category counts as "single description" when all its rows share one normalized description. Sort deterministically (row count desc, then description) before the greedy pass.
- [ ] **Step 4: Run** `npm run test:eval`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: add hybrid tune and test split for the categorization benchmark`.

### Task 6: Leumi file matching

**Files:**
- Create: `src/lib/categorization-eval/leumi-info.ts`
- Test: `scripts/test-categorization-eval-leumi.mjs`

**Interfaces:**
- Consumes: Leumi parsed rows from Task 1 (`date`, `chargedAmount`, `identifier`, `memo`).
- Produces: `export function matchLeumiInfo(fileRows: Array<{ date: string; chargedAmount: number; identifier?: string; memo?: string }>, stored: Array<{ id: number; date: string; chargedAmount: number; identifier: string | null }>): { infoById: Map<number, string>; matched: number; unmatchedStored: number[]; unmatchedFile: number }`

- [ ] **Step 1: Write the failing tests**:
  - `matches by date and amount`: one file row and one stored row with the same date and amount; `infoById.get(id)` is the file memo.
  - `reference breaks ties`: two stored rows with the same date and amount and identifiers `"111"` and `"222"`; the file row with identifier `"222"` matches the second.
  - `one-to-one`: two stored duplicates and one file row give 1 match and 1 `unmatchedStored`.
  - `no memo means no entry`: a matched file row without a memo adds nothing to `infoById` but counts as matched.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement**: amounts are compared to the cent. Among candidates, prefer an exact identifier match, then the first unused candidate.
- [ ] **Step 4: Run** `npm run test:eval`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: match Leumi export rows to stored rows for the benchmark`.

### Task 7: Variant helpers (retrieval, self-consistency) and the variant registry

**Files:**
- Create: `src/lib/categorization-eval/retrieval.ts`, `src/lib/categorization-eval/consistency.ts`, `src/server/ai/prompt-variants.ts`
- Test: `scripts/test-categorization-eval-variants.mjs`

**Interfaces:**
- Produces (retrieval.ts): `export function retrieveExamples(target: { id: number; line: string; normalizedDescription: string }, pool: Array<{ id: number; line: string; normalizedDescription: string; gold: string }>, k: number): Array<{ line: string; categoryName: string }>`. Uses cosine similarity of character 3-gram counts. Excludes every pool row with the same `normalizedDescription` (leave-one-description-out). Ties go to the lower id.
- Produces (consistency.ts): `export function aggregateSamples(answers: Array<{ categoryName: string | null; confidence: number | null }>): { categoryName: string | null; agreement: number; confidence: number; statedConfidence: number | null }`. Majority answer, with ties broken by the higher mean stated confidence and then alphabetically. `agreement = votes / k`, `confidence = max(1, round(7 * agreement))`, and `statedConfidence` is the mean stated confidence of the majority votes.
- Produces (prompt-variants.ts): `export interface PromptVariant { id: "V0" | "V1" | "V2" | "V3" | "V4" | "V5" | "V6" | "V7" | "V8" | string; render: RenderOptions; confidenceRubric: "baseline" | "anchored"; examples: { k: number } | null; samples: { k: number; temperature: number } | null; crossKindSigned: boolean; requiresConventions: boolean; categoryDescriptionOverrides: Record<string, string> | null }`, `export const VARIANTS: Record<string, PromptVariant>`, and `export function combineVariants(ids: string[]): PromptVariant` (the union of switches; a later id wins on conflicting numbers).

- [ ] **Step 1: Write the failing tests**:
  - `retrieval excludes same description`: a pool with the same description as the target returns none of those rows.
  - `retrieval ranks by similarity`: with pool lines `"הוראת קבע לדוגמה"`, `"משכורת"`, `"הוראת קבע אחרת"` (different descriptions from the target `"הוראת קבע"`), k=1 returns one of the two `הוראת קבע` lines.
  - `consistency`: answers `[A,A,B,A,null]` give `categoryName A`, `agreement 0.6`, `confidence 4`.
  - `registry`: `VARIANTS.V0` has all render switches false, `examples null`, `samples null`, `crossKindSigned false`, `categoryDescriptionOverrides null`. `V1` sets `dedupeSegments` and `includeDetails`. `V2` sets `includeDirection` and `includeSource`. `V3` sets `includeDayOfMonth`. `V5` sets `examples.k = 5`. `V6` sets `samples = {k: 5, temperature: 0.7}`. `V7` sets `confidenceRubric "anchored"`. `V8` sets `crossKindSigned`. `combineVariants(["V1","V2"])` has all four render switches of V1 and V2 on.
  - `V4 needs the conventions file`: `VARIANTS.V4.requiresConventions === true` and its `categoryDescriptionOverrides` is `null` in code. The CLI (Task 10) fills it from `data/eval/conventions.json`, which the maintainer writes before any V4 run (Task 12). If the file is missing, the CLI exits with `V4 needs data/eval/conventions.json`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** to the interfaces above.
- [ ] **Step 4: Run** `npm run test:eval`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: add prompt variants, example retrieval and self-consistency for the benchmark`.

### Task 8: Resource guard

**Files:**
- Create: `src/lib/categorization-eval/resource-guard.ts`, `scripts/eval/resource-sampler.mjs`
- Test: `scripts/test-categorization-eval-resources.mjs`

**Interfaces:**
- Produces (resource-guard.ts):
  - `export interface ResourceSample { at: string; vramUsedMb: number | null; vramTotalMb: number | null; freeRamMb: number; offloaded: boolean | null }`
  - `export interface ResourceLimits { vramFraction: number; minFreeRamMb: number }` with `DEFAULT_LIMITS = { vramFraction: 0.95, minFreeRamMb: 8192 }`
  - `export function breaches(sample: ResourceSample, limits: ResourceLimits): string[]` (empty when fine; codes `"offload"`, `"vram"`, `"ram"`)
  - `export interface RunConfig { numCtx: number; batchSize: number; k: number }` and `export function stepDown(cfg: RunConfig, minPromptTokens: number): RunConfig | null`. Order: halve `numCtx` while it stays at least `minPromptTokens + 1024` and at least 4096; then `batchSize` through 50, 25, 10, 5, 1; then `k` through 20, 10, 5, 3, 0; `null` when nothing is left.
- Produces (resource-sampler.mjs): `startSampler({ intervalMs, ollamaUrl, model, onSample }): { stop(): void; hasGpu: boolean }`. It runs `nvidia-smi --query-gpu=memory.used,memory.total --format=csv,noheader,nounits`; if the command is missing it sets `vram* = null` and `hasGpu = false`. It reads `os.freemem()`, and gets `offloaded = size_vram < size` for the model from `GET {ollamaUrl}/api/ps`.

- [ ] **Step 1: Write the failing tests**:
  - `breaches`: `{vramUsedMb: 23500, vramTotalMb: 24576}` gives `["vram"]`; `freeRamMb: 4000` gives `["ram"]`; `offloaded: true` gives `["offload"]`; all-null GPU fields with enough RAM gives `[]`.
  - `stepDown`: from `{numCtx: 32768, batchSize: 50, k: 5}` with `minPromptTokens 6000` the sequence starts `16384`, `8192`, then `batchSize 25` (because 4096 < 7024). From `{numCtx: 4096, batchSize: 1, k: 0}` it returns `null`.
  - `sampler without nvidia-smi`: with `PATH` pointing at an empty temp dir, `startSampler` yields samples with `vramUsedMb === null` and `hasGpu === false` and does not throw (Ollama `fetch` stubbed).
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** to the interfaces above.
- [ ] **Step 4: Run** `npm run test:eval`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: add GPU and RAM guard for the categorization benchmark`.

### Task 9: Gold-set loader and runner

**Files:**
- Create: `src/server/eval/gold-set.ts`, `src/server/eval/runner.ts`
- Test: `scripts/test-categorization-eval-runner.mjs` (temp `SPENT_DATA_DIR`, synthetic workspace and rows, stub provider)

**Interfaces:**
- Consumes: Tasks 2 to 8.
- Produces (gold-set.ts):
  - `export interface GoldRow { id: number; provider: string; date: string; description: string; memo: string | null; chargedAmount: number; currency: string; naturalKind: "expense" | "income"; gold: string; goldCategoryId: number; categorySource: "ai" | "user"; normalizedDescription: string; details: string | null }`
  - `export function loadGoldSet(opts: { workspaceId: number; until: string; providers: string[]; excludeIds: number[]; leumiInfo?: Map<number, string> }): { rows: GoldRow[]; excludedNaturalTransfer: number }`. It applies the spec query (`category_id IS NOT NULL`, `kind != 'transfer'`, `status = 'completed'`, `date <= until`, the listed providers) and sets `naturalKind = detectKind(description, provider, chargedAmount)`. Rows whose natural kind is `transfer` are left out and counted. `details` comes from `leumiInfo`.
- Produces (runner.ts): `export async function runVariant(opts: { provider: AIProvider; variant: PromptVariant; rows: GoldRow[]; half: Map<number, "tune" | "test">; halves: Array<"tune" | "test">; workspaceId: number; repeat: number; seed: number; config: RunConfig; examplePool: GoldRow[]; guard: { check(): string[] }; onPrompt?: (p: CategorizationPromptObservation & { batchIndex: number }) => void }): Promise<RowResult[]>`
  - Rows are split by `naturalKind`, shuffled with `seed`, and batched by `config.batchSize`.
  - `pastCorrections` and `matchingHistory` are always empty (leakage rule, spec section 5).
  - The category list for a batch is `getAllCategories(workspaceId, kind)` as `{name, description}` (identical to production), with V4 overrides applied. With `crossKindSigned`, the signed leaves of the other kind are added.
  - V5 example pools come only from the tune half.
  - V6 runs `samples.k` calls per batch at `samples.temperature` with seeds `seed + i`, then aggregates.
  - Each answer is mapped to rows by `index`. Missing, duplicate, out-of-range or unknown-category answers mark that row `invalid` (`confidence = 1`, `correct = false`).
  - A thrown batch marks all its rows invalid with `error` set, and the run continues.
  - Results are marked `truncated` when the usage `promptTokens >= config.numCtx`, and `resourceLimited` when `guard.check()` is non-empty after the call.

- [ ] **Step 1: Write the failing tests** (stub provider records calls and returns scripted mappings):
  - `loader applies the gold query`: synthetic rows covering a transfer kind, a pending row, a row after `until`, a card provider and an excluded id. Only the valid bank rows load, and a natural-transfer row is counted in `excludedNaturalTransfer`.
  - `baseline categories match production`: the categories passed to the stub equal `getAllCategories(ws, kind).map(c => ({name: c.name, description: c.description}))`.
  - `crossKindSigned adds signed leaves`: a signed income category appears in the expense batch's list only when V8 is on.
  - `bad answers are invalid, not shifted`: a stub answer missing index 1 and repeating index 0 gives row 1 `invalid`, row 0 scored from its first answer, and row 2 unaffected.
  - `a throwing batch does not stop the run`: batch 1 throws `"Ollama request failed: 500"`; its rows are `invalid` with that `error`, and batch 2 is scored.
  - `same seed, same batches`: two runs with seed 3 send identical row orders.
  - `examples never come from the test half or the same description`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** to the interfaces above (`import "server-only"` in both files).
- [ ] **Step 4: Run** `npm run test:eval && npm run lint`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: load the gold set and run prompt variants for the benchmark`.

### Task 10: `npm run eval:categorization`

**Files:**
- Create: `scripts/eval-categorization.mjs`
- Modify: `package.json` (`"eval:categorization": "node --conditions react-server --experimental-transform-types scripts/eval-categorization.mjs"`)
- Test: `scripts/test-categorization-eval-cli.mjs` (runs the CLI against a temp `SPENT_DATA_DIR` with synthetic data and a fake Ollama HTTP server on a random port)

**Interfaces:**
- Consumes: Tasks 4 to 9. Loader hooks are copied from `scripts/debug-import-classification.mjs`.
- Produces, on disk under `data/eval/` (or `--out <dir>`):
  - `split.json`, created on the first run and reused after. `--resplit` overwrites it.
  - `runs/<run-id>/meta.json` (args, provider, model, git commit, the gold-set row count by half and group, excluded counts, Leumi match stats)
  - `runs/<run-id>/gold.json`, `rows.jsonl` (one `RowResult` per line), `prompts.jsonl`, `resources.jsonl`, `report.md` (KPIs at `t = 4`, `λ = 10` per variant and half)
- Flags: `--variant` (repeatable, or `V1+V2` for a combination), `--baseline` (default `V0`), `--halves tune|test|tune,test` (default `tune`), `--runs` (default 3; seeds 1..runs), `--batch-size` (default 50), `--num-ctx` (default 8192), `--k`, `--leumi-file`, `--workspace` (default `Personal`), `--until` (default `2026-11-29`), `--provider`, `--model`, `--exclude-file` (default `data/eval/gold-exclusions.json`), `--conventions-file` (default `data/eval/conventions.json`), `--out`.

- [ ] **Step 1: Write the failing test** `cli writes a run folder`: run with `--variant V0 --runs 1 --out <tmp>`. Assert that `rows.jsonl` has one line per gold row, `report.md` contains `Expected cost` and `Brier`, `meta.json.model` is the configured model, and a second run reuses `split.json` unchanged.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Refuse to write into a git-tracked path: the run fails unless `git check-ignore <out>` succeeds or `--out` is a temp dir.
  - Start the resource sampler before the first call, record idle usage, and stop on completion.
  - When a breach occurs, finish the current call, mark its results, `stepDown`, retry the remaining batches, and log the change to `meta.json`.
  - If `stepDown` returns `null`: for a non-baseline variant, mark it "not feasible on this machine" and continue. For the baseline, exit with code 2 and the message `Baseline does not fit on this machine within the resource limits. The local-model approach is not relevant here.`
- [ ] **Step 4: Run** the test and `npm run lint`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: add the categorization benchmark command`.

### Task 11: `npm run eval:sweep` and the comparison report

**Files:**
- Create: `scripts/eval-sweep.mjs`, `src/lib/categorization-eval/report.ts`
- Modify: `package.json` (`"eval:sweep": "node --conditions react-server --experimental-transform-types scripts/eval-sweep.mjs"`)
- Test: `scripts/test-categorization-eval-report.mjs`

**Interfaces:**
- Consumes: `RowResult` (Task 4), `sweepThreshold`, `bestThreshold`, `summarize`, `pairedBootstrap`, `mcnemarExact`.
- Produces (report.ts): `export function compareVariants(rows: RowResult[], baseline: string, lambdas = [3, 10, 30]): Comparison` and `export function renderComparison(c: Comparison): string` (markdown).
  - Per variant and half, at `t = 4` and at the tune-half `t*`: the two headline KPIs, accuracy (per row and per description), review rate, silent-error rate, AUROC, reliability table, invalid rate, tokens per row and wall time per row. Splits by bank, kind and `category_source`.
  - The paired cost difference against the baseline (bootstrap CI) and McNemar.
  - A `wins` flag per the spec's winning rule: both headlines lower at each variant's own `t*`, SilentErrorRate not higher, and the bootstrap CI excluding 0.
  - The λ table for 3, 10 and 30.
  - Rows with `resourceLimited` or `truncated` are excluded from decisions and counted.
- CLI: `npm run eval:sweep -- <run-id> [<run-id> ...] [--baseline V0]` writes `data/eval/runs/<first-run-id>/sweep.md` and `sweep.json`. It makes no model calls.

- [ ] **Step 1: Write the failing tests**:
  - `t* is chosen on tune only`: a synthetic set where tune favours `t = 5` and test favours `t = 3` reports `tStar = 5` and evaluates test at 5.
  - `wins requires both headlines`: a variant with lower cost but higher Brier gives `wins = false`.
  - `limited rows are excluded`: rows with `resourceLimited` don't change the KPIs and are counted in the report.
  - `lambda table`: the comparison has entries for λ 3, 10 and 30.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** to the interfaces above.
- [ ] **Step 4: Run** `npm run test:eval && npm run lint`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: add threshold sweep and variant comparison for the benchmark`.

### Task 12: Run the experiments (operational, no code)

Done by the orchestrating session, not a subagent. It needs the maintainer at two gates. Everything stays in `data/eval/`.

- [ ] **Step 1: Preconditions.** The maintainer confirms the gold set is closed and `data/eval/gold-exclusions.json` exists (at least `[2386, 2773]` unless the review removed those rows). Ollama is running and `qwen3.8:27b` is pulled.
- [ ] **Step 2: Baseline.** Run `npm run eval:categorization -- --variant V0 --runs 3 --leumi-file "<Leumi xlsx>"`. Check `meta.json`: gold counts by half, Leumi matches (expect about 104 of 109 stored rows matched), no truncation, no resource limit. If the baseline exits with code 2, stop and report to the maintainer.
- [ ] **Step 3: Gate 1 (maintainer).** Show the baseline report. The maintainer writes `data/eval/conventions.json` (category name → added description text) for V4, from their own conventions, before any V4 result is seen.
- [ ] **Step 4: Single variants.** Run `--variant V1` through `--variant V8`, one at a time, `--runs 3`, tune half. Every CLI run also runs the baseline V0 first, so each run folder holds V0 plus one variant. Then `npm run eval:sweep -- <run-V1> <run-V2> ... <run-V8>`: entries are named `<variant>@<run-id>`, and the default `--baseline V0` compares each entry with V0 from its own run (same seeds, same batches). The Step 2 run does not need to be passed.
- [ ] **Step 5: Combine.** Combine the variants that won (for example `--variant V1+V2+V8`), run, then `npm run eval:sweep -- <combination-run>` and confirm the combination still wins against the V0 of that run.
- [ ] **Step 6: Context size (spec section 7)**, on the best combination and the tune half. One CLI run per point, each with `--baseline <best> --variant <best>` so the run holds only the best combination (no extra V0 pass); exit code 2 then means that point does not fit on this machine. Truncation (prompt plus output tokens at or above `num_ctx`) stops the point with exit code 3: raise `--num-ctx` and rerun.
  - C1: `--batch-size` 1, 5, 10, 25, 50, 100, with `--num-ctx` large enough for each, and confirm the guard allows it.
  - C2: if V5 is kept, `--k` 0, 3, 5, 10, 20.
  - C3: `--num-ctx` 4096, 8192, 16384, 32768. Before C3, check live that Ollama's `prompt_eval_count` counts the whole prompt and not only the part outside a cached prefix (send the same batch twice and compare the counts); if it excludes cached tokens, the truncation check undercounts and C3 needs another token source.
  - Compare the points with `npm run eval:sweep -- <combination-run> <point-runs...> --baseline <best>@<combination-run>`: one global baseline (the Step 5 run at the default batch 50 and `num_ctx` 8192), paired by row id and repeat. Each entry label shows its config (ctx, batch, k), and `report.md` of each run gives its peak VRAM, minimum free RAM and offload status.
  - Choose the smallest settings within noise of the best, preferring lower wall time. Record configurations that don't fit.
- [ ] **Step 7: Final test, once.** Run `npm run eval:categorization -- --variant <final> --halves test --runs 3` with the chosen settings flags. The run holds V0 and the final variant at those settings, on the test half only. Then `npm run eval:sweep -- <test-run> --tstar-from <tune-run>`, where the tune run has the same variant ids and settings (the Step 5 run when the settings are the defaults, otherwise a tune run of `--variant <final>` with the chosen settings). Each test entry is evaluated at the t* of the same variant id from that tune run; without `--tstar-from` a test-only entry has no t* and cannot win. If the chosen settings differ from production (batch 50, `num_ctx` 8192), also run `npm run eval:categorization -- --variant V0 --halves tune,test --runs 3` at the defaults (it has its own tune rows, so its t* is its own) and compare with `npm run eval:sweep -- <test-run> <production-run> --baseline V0@<production-run> --tstar-from <tune-run>`.
- [ ] **Step 8: Gate 2 (maintainer).** Present `sweep.md`: test-half KPIs at `t*` and `t = 4`, the paired CI, the λ table, wall time per row, and peak VRAM. The maintainer decides whether to ship, including any V6 multi-call cost and any `LOW_CONFIDENCE_MAX` change. No real rows go into any message that leaves the machine, any commit, or any doc.

### Task 13: Ship the winner (only after Gate 2)

Its scope depends on Gate 2, so it gets its own short plan then. Known requirements:
- `categorizeWorkspaceTransactions` fills the new `TransactionForCategorization` fields (`signedAmount`, `date`, `source`, `details` from the memo) and passes the winning `PromptVariant` to the provider.
- Update `batchSize`, the Ollama `num_ctx` (computed from the prompt length if the experiments support it) and `LOW_CONFIDENCE_MAX` only if Gate 2 decided so. Tests in `test:logic` cover each changed constant.
- V8 in production uses the same signed-category rule as `pickerCategories`.
- At the end, tell the maintainer the Android APK needs rebuilding (`npm run mobile:apk`), because `src/server/ai/`, the Leumi parser and the transaction query changed.
