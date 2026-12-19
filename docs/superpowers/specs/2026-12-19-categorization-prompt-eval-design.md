# Categorization prompt evaluation and optimization

Date: 2026-12-19

## Intent

The AI step of the categorization pipeline (`src/server/sync/categorization.ts`, prompt in `src/server/ai/prompts.ts`) decides the category of bank rows that rules, merchant memory and the history vote do not settle. Bank rows are where the prompt sees the least useful text:

- **Hapoalim:** the parser builds the description from `הפעולה · פרטים · לטובת · עבור` and stores `פרטים` again as the memo. `פרטים` usually already holds `לטובת: … עבור: …`, so the payee appears about three times in one prompt line.
- **Leumi (new `.xlsx` export):** the `מידע נוסף` column (payee, end date, free-text purpose of a standing order or transfer) is never read. The prompt sees only short descriptions such as `הוראת קבע`.
- **Every row:** the prompt sends `Math.abs(amount)`, so the model cannot tell money in from money out, and it never learns the bank or the date.

The maintainer wants to measure the current prompt on their own labeled history, change the input and the prompt, and keep only changes that measurably improve both category correctness and the usefulness of the model's confidence.

## Goals

1. A repeatable benchmark, `npm run eval:categorization`, that scores any prompt variant on a gold set of labeled bank rows, using the production prompt builder, provider and response parser.
2. Two headline KPIs and a set of supporting ones (below), with a paired comparison against a baseline run.
3. Fix the two input problems: remove the Hapoalim repetition from the prompt, and import Leumi's `מידע נוסף`.
4. Explore further prompt improvements and keep the ones that win.
5. Ship the winning prompt to production.

## Non-goals

- Changing rules, merchant memory or the history vote. They are out of scope, with one exception noted under "Production follow-up".
- Card exports (Max, Isracard, CAL). The benchmark is bank rows only for now; the harness should not preclude adding cards later.
- Fine-tuning or training a model.
- Building a labeling UI. Finalizing the gold set happens in a separate session.

## Anti-goals

- **Anything that changes the dedup hash of stored rows.** `src/server/lib/dedup.ts` hashes `description` (and `identifier`). A shorter Hapoalim description in the parser would make every Hapoalim row look new on the next import and double count it. The Hapoalim cleanup must live in the prompt rendering, not the parser.
- **Anything that changes merchant-memory or history keys** (both use the normalized `description`), which would silently orphan the user's corrections.
- **Real data in tracked files.** The gold set, files and results stay in `/data/` and `/transactions/` (gitignored). Tests use synthetic builders (`scripts/import-workbook-test-helpers.mjs`). Examples in this doc are invented.
- **A benchmark win that leaks the answer.** No variant may show the model the row's own label, directly or through history or few-shot examples (see "Leakage").

## Constraints

- **Production model:** the workspace runs Ollama locally with `qwen3.8:27b` (`ai_provider = ollama`). The benchmark defaults to the configured provider and model, with flags to try others (`--provider claude --model …`). A cloud provider sends the rows off the machine; it is opt-in per run.
- **Small gold set:** about 236 rows and about 70 distinct descriptions. One row is about 0.4% of accuracy; a 95% interval is about ±5 points. Differences must be judged with a paired test, not by eye.
- **Leumi extra info only exists in files.** The gold rows were imported from the older Leumi export, which has no `מידע נוסף`. The benchmark attaches it from a new-format export by matching rows (below).
- Repo conventions apply: `import "server-only"` in `src/server/`, no em dashes, both locale files for any UI string (none expected), conventional commits.

## Data

### Gold set

- Source: `data/spent.db`, workspace `Personal` (id 21).
- Rows: `provider IN ('hapoalim_bank_account','leumi_bank_account')`, `date <= '2026-11-29'`, `category_id IS NOT NULL`, `kind != 'transfer'`, `status = 'completed'`.
- Label: the stored `category_id`, whether set by the user, a rule or the AI. The maintainer reviewed and accepted all of them.
- Exclusions: an exclusion list in `data/eval/gold-exclusions.json` (row ids), starting with the two confirmed Leumi today-section duplicates. The separate gold-set review session may add to it or change categories in the database; the benchmark reads the database at run time, so it picks those changes up.
- **Rows decided by rules stay in.** The benchmark tests the AI classifier on every row regardless of how production routed it. Some rule rows sit in a signed category of the other kind (for example an outgoing standing order filed in `Rent`, an income category that counts both ways). The baseline sends only the categories of the row's kind, exactly as production, so these rows count as errors there; variant V8 makes them reachable.
- The gold set is frozen once the maintainer's review session closes it (at the time of writing: 236 rows, 13 categories).
- The gold set is materialized per run into `data/eval/runs/<run-id>/gold.json` (row id, fields sent to the model, label) so a run can be reproduced after the database changes.

### Tune / test split (hybrid, balanced by category)

The gold set is split once into a **tune** half and a **test** half, and the assignment is saved to `data/eval/split.json` so every run uses the same split.

- **Categories with two or more distinct descriptions:** split by normalized description, so a description never appears in both halves. Descriptions are assigned greedily (largest first) to whichever half has fewer rows of that category, so each category's rows are roughly halved. A description whose rows carry several labels is assigned by its majority label.
- **Categories with a single description** (for example a mortgage or a monthly cheque): split by date, earlier rows to tune and later rows to test. This mirrors production, where a recurring payment is learned and then seen again.
- Every category with at least two rows appears in both halves.
- All prompt work (choosing variants, writing V4 conventions, picking k, batch size and context size) uses the tune half only. The test half is run **once**, at the end, on the baseline and the final variant.
- Trade-off accepted: about 118 rows per half, so only fairly large improvements reach significance.

### Source files for extra fields

Passed on the command line, never committed:

- Leumi new-format export (`.xlsx`, header row with `מידע נוסף`), covering 2026-01-01 to 2026-11-18.
- Hapoalim export (`.xlsx`), covering 2026-01-01 onward. Not needed for the Hapoalim fix (the database holds the same fields), used only to verify that the prompt rendering agrees with a fresh parse.

Matching Leumi file rows to stored rows: same date and same signed amount, then same reference (`אסמכתה` against `identifier`) when it disambiguates, one-to-one. A first check matched 104 of 109 stored Leumi rows, and 49 of the 81 Leumi gold rows gain a `מידע נוסף` text. Unmatched rows run without it and are counted in the report.

## Approaches considered

| | Approach | Trade-off | Decision |
|---|---|---|---|
| A | Repo script that calls the production prompt builder, provider and parser, reading the gold set from the database at run time | Measures exactly what ships; needs the same Node loader setup as `debug:import-classification` | **Chosen by the maintainer** |
| B | Export the gold set to JSONL and experiment in a notebook | Fastest iteration, good for plots; prompt and parser are copies that drift, and every win has to be ported and re-verified | Rejected |
| C | An AI-only mode inside `debug:import-classification` | Reuses code, but that tool replays whole imports into a copy database: slow, mixes concerns | Rejected |

## Design

### 1. Structured transaction input to the prompt

`TransactionForCategorization` (`src/server/ai/types.ts`) gains optional fields, filled by the categorization pipeline and the eval alike:

- `signedAmount` (keep `amount` for compatibility, or replace it): lets the prompt say money in or out.
- `source`: `bank` or `card` and the institution (from `provider`).
- `date` (ISO).
- `details`: extra text that is not already in the description (see below).

A pure function `renderTransactionForPrompt(txn, variant)` produces the prompt line. It lives next to the prompt builder and is unit-tested with synthetic rows. Variants decide which fields it includes.

**Hapoalim de-duplication (prompt only).** The stored description keeps its current form. The renderer splits it on ` · `, drops segments that are exact or contained repeats of an earlier segment, and drops the memo when its normalized text is contained in the description. Invented example:

```
stored:   "העב' לאחר-נייד · לטובת: חברת דוגמה בעמ עבור: חשבון 123 · חברת דוגמה בעמ · חשבון 123"
memo:     "לטובת: חברת דוגמה בעמ עבור: חשבון 123"
rendered: "העב' לאחר-נייד · לטובת: חברת דוגמה בעמ עבור: חשבון 123"
```

### 2. Leumi `מידע נוסף` in the parser

`LEUMI_COLUMN_HEADERS` in `src/lib/imports/xlsx-parser.js` gains `info: ["מידע נוסף"]`. The memo becomes `הערה` and `מידע נוסף` joined with ` · ` (either may be empty). The memo is not part of the dedup hash, so re-importing is safe.

Already-imported Leumi rows keep an empty memo: a re-import finds them as duplicates and skips them. A small backfill step fills the memo of a matched duplicate when the stored memo is empty and the file has one. This is the only write to existing rows, it touches only `memo`, and it needs a test with synthetic rows. Whether it runs on every import or as a one-off command is left to the builder; on every import is preferred so other users get it too.

### 3. The benchmark: `npm run eval:categorization`

`scripts/eval-categorization.mjs`, using the same loader hooks as `scripts/debug-import-classification.mjs`.

Inputs (flags):

- `--variant <name>` (repeatable): prompt variants, defined in code under `src/server/ai/prompt-variants/` so the winner can ship without a port.
- `--leumi-file <path>`: Leumi new-format export to attach `מידע נוסף`.
- `--runs <n>` (default 3): repeated runs per variant to measure run-to-run spread.
- `--provider`, `--model`: default to the workspace's configured provider and model.
- `--workspace` (default `Personal`), `--until` (default `2026-11-29`).

Behaviour:

- Every gold row goes straight to the AI. Rules, memory and the history vote are skipped.
- Rows are sent in the production batch size (50), per kind (expense rows with expense categories, income rows with income categories), exactly as `categorizeWorkspaceTransactions` does. Batch composition is fixed by a seeded shuffle so variants see the same batches.
- The categories and their descriptions come from the workspace, as in production. A variant may override category descriptions (for the "conventions" idea below) without writing to the database.
- Raw prompts, raw responses, parsed mappings and timings are saved per run under `data/eval/runs/<run-id>/`.

Outputs: `data/eval/runs/<run-id>/report.md` and `report.json` with the KPIs below per variant, plus the paired comparison against the variant marked `--baseline` (default: the current production prompt).

### 4. KPIs

Notation: $N$ gold rows, $\hat y_i$ the predicted category, $y_i$ the label, $c_i \in \{1..7\}$ the returned confidence. A missing or invalid answer counts as wrong with $c_i = 1$.

Headline (both lower is better):

- **Expected cost per row**
  $\text{Cost} = r\cdot\text{ReviewRate} + \lambda\cdot\text{SilentErrorRate}$, where ReviewRate is the share with $c_i \le 4$ (`LOW_CONFIDENCE_MAX`), SilentErrorRate the share with $c_i \ge 5$ and $\hat y_i \ne y_i$, $r = 1$, $\lambda = 10$. Unit: reviews per row. Flagging everything costs exactly 1.0.
- **Brier score**
  $\text{BS} = \frac{1}{N}\sum_i (p(c_i) - \mathbb{1}[\hat y_i = y_i])^2$ with the fixed mapping $p(c) = (c - 0.5)/7$. A constant 0.5 scores 0.25. The mapping is a convention and must not change between variants.

**Category-balanced weighting.** Both headline KPIs are weighted so that every category counts equally:
$w_i = 1/(K\,n_{y_i})$, where $n_{y_i}$ is the number of rows whose **gold** label is $y_i$ and $K$ the number of category groups; the weights sum to 1, so the units stay the same. Categories with fewer than 5 rows are pooled into one "rare" group before weighting, so a single row cannot swing the score (without pooling, a one-row category would decide 1/K of it). Weights are computed within each half of the split. Unweighted per-row values are reported alongside.

Supporting: accuracy per row and per distinct normalized description (macro); ReviewRate and SilentErrorRate separately; confidence AUROC (correct vs wrong); a reliability table (accuracy per confidence level); per-category accuracy and confusion pairs; invalid-answer rate; prompt tokens per row and wall time.

All KPIs are reported overall and split by bank (Hapoalim, Leumi) and kind (expense, income).

**Per-row results are saved, and the threshold is swept afterwards.** Every run writes `data/eval/runs/<run-id>/rows.jsonl`, one line per gold row, variant and repeat, with: row id, split half, category group and weight, gold category, predicted category, returned confidence (and, for V6, the agreement ratio and the stated confidence separately), correct or not, invalid-answer flag, seed, batch index, and the truncation flag. Raw prompts and responses stay alongside. Nothing about the review threshold is applied at run time.

A second command, `npm run eval:sweep -- <run-id>...`, reads only the saved rows (no model calls) and computes:

- for every review threshold $t \in \{1..7\}$ (flag a row when $c \le t$): ReviewRate, SilentErrorRate and the category-balanced cost, per variant and per half;
- the best threshold $t^\* = \arg\min_t \text{Cost}(t)$ on the **tune** half, then the cost at that $t^\*$ on the **test** half;
- the same table at $\lambda \in \{3, 10, 30\}$ as a sensitivity check. $\lambda$ stays fixed at 10 for decisions; it is a price set by the maintainer, never tuned.

Prompts are compared at their own $t^\*$ (from the tune half) as well as at today's $t = 4$. If the final $t^\*$ differs from 4, `LOW_CONFIDENCE_MAX` changes in production along with the prompt. The Brier score does not depend on $t$.

**Winning rule:** a variant beats the baseline when, each at its own tuned $t^\*$, it lowers both headline KPIs, does not raise SilentErrorRate, and the paired difference in per-row cost is significant (paired bootstrap over rows, 95% interval excluding zero; McNemar on correctness as a cross-check). If the two headlines disagree, cost decides.

### 5. Leakage

- The history block and the past-corrections block are off in the baseline and in every variant unless the variant is explicitly about them.
- Any variant that shows examples or history from the user's data uses **leave-one-description-out**: when a row is evaluated, no example or history entry may come from any row with the same normalized description. This mirrors production, where the AI only sees rows whose description the history vote could not settle.

### 6. Variants to test

Each is a separate variant so its effect can be measured alone, then the winners are combined.

| # | Variant | What changes | Why it may help |
|---|---|---|---|
| V0 | Baseline | The current production prompt and fields | Reference |
| V1 | Clean input | Hapoalim de-duplication; Leumi `מידע נוסף` as details | Less noise, more signal on Leumi |
| V2 | Direction and source | Signed amount (`-400.00 ILS (out)`), bank vs card, institution | The model can tell a refund from a payment, a bank row from a card row |
| V3 | Date | Day of month | Salary, rent and loan repayments recur on fixed days |
| V4 | Conventions in category descriptions | Add the household's conventions to the descriptions sent (for example where loan repayments and own-account transfers go), as a variant-level override | The independent review found most disagreements are conventions, not misreadings |
| V5 | Retrieved examples | Up to k labeled rows most similar to each row (character n-gram similarity on the rendered line, leave-one-description-out), shown as examples | kNN-selected in-context examples beat random ones (Liu et al., 2022) |
| V6 | Confidence by agreement | Sample the prompt k times (temperature > 0), take the majority category, and set confidence from the agreement ratio, optionally combined with the stated confidence | Stated confidence tends to be overconfident; consistency-based confidence usually discriminates better (Xiong et al., 2024; Wang et al., 2023) |
| V7 | Confidence rubric | Rewrite the 1-7 scale with concrete anchors tied to the available evidence (generic description and no details means at most 3) | Cheaper alternative to V6 for calibration |
| V8 | Signed categories across kinds | Add the signed categories of the other kind to the list, as the app's category picker already does (`pickerCategories`) | Makes rule-style answers (an outgoing standing order in `Rent`) reachable for the AI |

V5 and V6 cost more calls; with Ollama that is time, not money. The report shows tokens and wall time so the trade-off is visible.

### 7. Context size experiment

The maintainer asked whether a different context size improves results and what the optimal size is. "Context size" covers two separate knobs, and the experiment keeps them apart:

- **`num_ctx` (Ollama's context window, today 8192 tokens).** It is a ceiling, not an input: it sets how much prompt the model can read and how much memory the KV cache takes. A larger window does not change the answer when the prompt already fits; when the prompt does not fit, Ollama drops the overflow silently and quality falls. So the optimal `num_ctx` is the smallest size that fits the largest prompt plus the answer, with margin.
- **Prompt length (how much is actually sent per call).** This can change quality: more rows per batch and more examples mean a longer prompt, and models use information in the middle of long inputs less reliably (Liu et al., 2024).

Experiments, all on the tune half with the best variant so far:

| # | Sweep | Values | Fixed |
|---|---|---|---|
| C1 | Rows per batch | 1, 5, 10, 25, 50 (production), 100 | `num_ctx` large enough for every value |
| C2 | Retrieved examples (if V5 is kept) | k = 0, 3, 5, 10, 20 | the best batch size from C1 |
| C3 | `num_ctx` | 4096, 8192, 16384, 32768 | the best batch size and k |

- **Truncation check.** Ollama returns `prompt_eval_count` (tokens actually read). The provider exposes it to the benchmark; a call whose prompt was cut (count at the ceiling, or below the expected prompt size) is marked truncated, and the run reports how many calls were truncated. C3 should show flat KPIs above the size where truncation stops, and a drop below it.
- **Per point** the report gives the two headline KPIs, accuracy, wall time per row, prompt tokens per call, peak memory if available, and truncated calls.
- **Choosing the optimum:** the smallest batch size, k and `num_ctx` whose headline KPIs are within noise of the best point (paired bootstrap), preferring lower wall time. The chosen values feed the final test run and, if they differ from today's, production (`batchSize` in `categorization.ts`, `num_ctx` in the Ollama provider, ideally computed from the prompt length rather than fixed).

### 8. Resource guard (GPU and RAM)

The benchmark runs the production model locally (Ollama on Windows, a 24 GB RTX 3090 and 64 GB of system RAM at the time of writing). Larger batches, more examples and a larger `num_ctx` grow the KV cache. When the model plus cache no longer fits in VRAM, Ollama moves layers to the CPU and system RAM, and on Windows the driver can also spill VRAM into shared system memory. Either way the run slows down sharply and can exhaust RAM. The benchmark must notice this and back off, never push through.

**Measurements**

- **Placement, per configuration:** after the model is loaded with a configuration's options, query Ollama `GET /api/ps` and compare `size_vram` with `size`, and read `context_length`. `size_vram < size` means part of the model runs on the CPU (offloaded).
- **Live usage, during the run:** a sampler every 2 seconds records GPU memory used and total (`nvidia-smi --query-gpu=memory.used,memory.total --format=csv,noheader,nounits`) and free system RAM (Node `os.freemem()`). Samples go to `data/eval/runs/<run-id>/resources.jsonl`; the report gives peak VRAM, minimum free RAM and offload status per configuration.
- **Idle baseline:** usage before the model is loaded is recorded, since other programs share the GPU.

**Limits** (constants, adjustable by flag)

- Offload: any `size_vram < size`.
- VRAM: used above 95% of total.
- RAM: free system RAM below 8 GB.

**Back-off**

1. When a configuration breaks a limit, its current call is allowed to finish but its results are marked `resource_limited` and not used for decisions.
2. The benchmark steps down, in this order: `num_ctx` to the next smaller value that still fits the measured prompt length; then rows per batch (50, 25, 10, 5, 1); then retrieved examples k (if V5 is in use).
3. It retries with the smaller configuration and records the largest configuration that fits fully on the GPU.
4. The context-size sweeps (section 7) only include configurations that fit; larger ones are reported as "does not fit on this machine".

**When nothing fits**

- If a variant cannot run within the limits even at `num_ctx` 4096, one row per batch and no examples, that variant is reported as **not feasible on this machine** and dropped.
- If the baseline itself cannot run within the limits, the local-model approach is not relevant on this hardware. The benchmark stops and says so, and the decision on another model (a smaller local one or a cloud provider) goes back to the maintainer.

### 9. Production follow-up

The winning variant becomes the production prompt: the pipeline passes the new structured fields, and `buildCategorizationPrompt` uses the winning renderer. A V5-style example retrieval in production would reuse the history data the pipeline already loads.

Out of scope here, but surfaced by this work: merchant memory and the history vote key on the description alone, so a generic description such as `הוראת קבע` or a payment-app name gets one category for every payee. Making the key include the details, or sending generic descriptions straight to the AI, is a separate design.

Shipping touches `src/server/ai/` and the Leumi parser, so the Android APK needs a rebuild afterwards (`npm run mobile:apk`).

## Calls made after the builder review

These were settled by the designer, not the maintainer; the maintainer can override them.

- **Labels made by the current prompt.** The maintainer reviewed and accepted the AI labels, so they stay in the gold set. Because they may lean toward the baseline, every KPI is also reported split by `category_source` (`user` vs `ai`). The separate gold-set review session owns `gold-exclusions.json` and any relabeling; the benchmark only reads them.
- **Provider sampling options.** `AIProvider.categorize` gains optional per-call settings (`temperature`, and for Ollama `num_ctx`). Production keeps its current values (`temperature: 0`, `num_ctx: 8192`). The benchmark uses them for V6 and for the context size.
- **Repeated runs.** With `temperature: 0`, repeating identical calls measures nothing. Each of the `--runs` uses a different shuffle seed (so batch composition changes), and the same seeds are shared by all variants, which keeps the comparison paired.
- **Context overflow.** Ollama truncates an over-long prompt silently. The benchmark estimates prompt tokens per batch and fails the run (no silent degradation) when a batch would exceed `num_ctx`. V5 may use a smaller batch or a larger `num_ctx`; the report states which.
- **Provider scope.** Variants are chosen on the configured production model (Ollama `qwen3.8:27b`). Before shipping, the winner gets one confirmation run on the cloud default model only if the maintainer opts in to sending rows to a cloud provider. One prompt builder serves all providers; no per-provider variants.
- **Cost of V5 and V6.** Both are judged on KPIs and also on wall time per row. Shipping a variant that needs more than one model call per batch (V6) is a separate decision for the maintainer, made with the measured time.
- **Direction for cards (V2).** Bank-only for now: the signed amount is shown as stored. Card sign semantics are deferred until cards join the benchmark.

## Left to the builder

- Exact module layout under `src/server/ai/prompt-variants/` and how variants are registered.
- The n-gram similarity details and k for V5 (start with k = 5).
- Sampling temperature and k for V6 (start with k = 5, temperature 0.7) and how stated confidence and agreement are combined.
- Report formatting.
- Whether the Leumi memo backfill runs on every import or as a command (every import preferred).

## References

- J. Liu, D. Shen, Y. Zhang, B. Dolan, L. Carin, W. Chen, "What Makes Good In-Context Examples for GPT-3?", DeeLIO 2022. https://aclanthology.org/2022.deelio-1.10
- X. Wang et al., "Self-Consistency Improves Chain of Thought Reasoning in Language Models", ICLR 2023. https://arxiv.org/abs/2203.11171
- M. Xiong et al., "Can LLMs Express Their Uncertainty? An Empirical Evaluation of Confidence Elicitation in LLMs", ICLR 2024. https://arxiv.org/abs/2306.13063
- N. F. Liu et al., "Lost in the Middle: How Language Models Use Long Contexts", TACL 12:157-173, 2024. https://doi.org/10.1162/tacl_a_00638
- K. Tian et al., "Just Ask for Calibration", EMNLP 2023. https://aclanthology.org/2023.emnlp-main.330
- T. Gneiting, A. E. Raftery, "Strictly Proper Scoring Rules, Prediction, and Estimation", JASA 102(477), 2007. https://doi.org/10.1198/016214506000001437
- Y. Geifman, R. El-Yaniv, "Selective Classification for Deep Neural Networks", NeurIPS 2017. https://arxiv.org/abs/1705.08500
