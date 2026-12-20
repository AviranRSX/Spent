# Categorization benchmark v2: cards, trip categories, per-category thresholds and the full pipeline

Date: 2026-12-20. Builds on `2026-12-19-categorization-prompt-eval-design.md` (v1) and its results report (private, in `data/eval/`).

## Intent

v1 measured the AI step on bank rows only and found three things: the prompt input fixes (V1), the household conventions in the category descriptions (V4) and the signed categories of the other kind (V8) win; raising the review threshold from 4 to 6 is the largest single gain; and a global threshold hides very different reliability per category. Card rows, about three quarters of the household's spending rows, were never measured.

The maintainer's goal is to **review fewer rows without letting more wrong answers through silently**. v2 therefore:

1. adds a reviewed, stratified card gold set to the bank gold set and reruns the baseline and the useful variants on both;
2. finds a review threshold **per predicted category**, judged by the same KPIs as v1, so reliable categories are reviewed less and unreliable ones more;
3. makes the AI choose only everyday categories, and adds a rule that moves trip purchases to new trip-only categories;
4. replays the **full pipeline** (rules, merchant memory, history vote, AI) month by month, so the maintainer sees which step decided every row and what the threshold does over time.

## Goals

1. Gold set v2: bank gold (v1) plus the reviewed card sample, with the exclusions below, and a fresh tune/test split.
2. AI-only runs of V0, V1, V2, V3, V4, V7, V8 and the combinations listed below, 3 repeats each.
3. A per-category threshold method, chosen on tune, compared on test with the global threshold under the v1 winning rule.
4. Trip categories in production: the AI never sees them; a rule maps an everyday category to its trip version for rows on a confirmed trip.
5. A full-pipeline replay with realistic feedback, reporting the deciding step, the category, the confidence and correctness per row, and the same KPIs.

## Non-goals

- V5 (retrieved examples) and V6 (self-consistency). v1 showed V6 is worse and 5x slower, and V5 hurts once conventions are in place.
- The context and batch-size sweep. v1 settled batch 50 and `num_ctx` 8192; v2 keeps them.
- Shipping the winning prompt or the thresholds to production. v2 measures and recommends; shipping is a separate decision after the report.
- Changing the merchant-memory or history-vote keys (v1 follow-up, still separate).

## Anti-goals

- **Real data in tracked files.** Gold sets, exclusions, conventions, run folders and reports stay in `data/eval/`. Code, tests and docs use invented values. Trip names, destinations and merchant names never appear in tracked files.
- **Leakage.** No step may see a row's own label: not the AI (history and corrections hidden in AI-only runs), not the threshold fit (tune only), not the replay (only rows dated before the current batch).
- **Changing stored categories outside the trip mapping rule.** The trip rule only ever moves a row between an everyday category and its own trip version.
- **Changing the dedup hash** or anything it reads.

## Data

### Gold set v2

- **Bank:** as v1 (Hapoalim and Leumi, workspace Personal, completed, categorized, not transfer, up to 2026-11-29), with `data/eval/gold-exclusions.json`.
- **Card:** exactly the rows in `data/eval/card-gold/sample.json` (stratified two-stage sample, 261 rows, each with its inclusion probability). The label is the row's category in the database now; the review applied every change there. Rows without an explicit decision were rows where the Opus pre-label agreed with the stored category, and count as kept.
- **Exclusion of one trip.** All rows of one confirmed trip whose merchant names are romanized from a non-Latin script are excluded from the gold set, the split and the replay stream: the model cannot read those names, so they measure nothing useful. The excluded ids are written to `data/eval/card-gold/exclusions.json` by a script that resolves the trip's members with `getTransactionTripInfo`, plus any row the maintainer adds by hand (for example a member charged in shekels that membership misses). The trip is chosen by id on the command line, never named in code.
- **Trip labels are scored on the everyday category.** A gold label that is a trip version (for example "Trip Restaurants") counts as its everyday category ("Restaurants") when scoring the AI. The replay scores the final stored category, trip mapping included.
- **Sampling weights.** Card rows carry `weight = 1/p`. Category-balanced KPIs use v1's weights (each category group counts equally). Row-weighted figures for cards use the sampling weights, so they describe the real card mix, and are labelled as such.

### Split v2

A fresh hybrid split (v1 `hybridSplit`) over bank plus card, saved to `data/eval/split-v2.json`. v1's test half was used once; its rows can land in either v2 half. The report also gives test results on card rows alone and on bank rows alone.

### Conventions file v2

`data/eval/conventions-v2.json` (private) holds the V4 description overrides. **Every category the AI can choose gets at least one household-convention sentence**, not only the categories v1's draft covered (the maintainer's request). The file starts from v1's draft and adds conventions that follow from the maintainer's reviewed labels, for both banks and cards (for example: where securities sales go, that Travel is only car rental and agencies, that bars are Restaurants, that bakeries are Coffee & Cafes, where a merchant tagged with the wrong sector by the card company goes). Where the household has no special rule for a category, its sentence states the boundary with its nearest neighbours as the labels show it (for example Health vs Insurance, Home vs Shopping). Every convention must agree with the gold labels; a convention that contradicts a label is a bug in the convention. Conventions are written from **tune rows only**, and a test checks that the file names only categories that exist and covers every category in the AI's list.

## AI-only benchmark (part 1)

Same harness as v1 (`npm run eval:categorization`, `npm run eval:sweep`). Changes:

- `loadGoldSet` accepts an explicit id list plus per-row metadata (sampling weight, stratum) in addition to providers, and the CLI gains `--gold v2` that loads bank plus the card sample minus exclusions.
- **Trip versions hidden.** The category list sent to the AI leaves out trip versions (see part 3). Until part 3 lands, the eval identifies them through `data/eval/card-gold/trip-categories.json` (trip version id to everyday id).
- **Cards in V2.** Card amounts are stored negative for purchases and positive for refunds. V2 renders card rows as `purchase` or `refund` with the absolute amount, and bank rows as v1 (`in` or `out`).
- **Runs:** V0, V1, V2, V3, V4, V7, V8, V1+V4+V8 (v1 winner), V1+V3+V4+V8, V2+V3+V4+V8, V1+V2+V3+V4+V8. Batch 50, `num_ctx` 8192, 3 repeats with shared seeds. Tune half first; the test half runs once at the end for V0 and the final variant.
- KPIs, weighting, sweep and winning rule: exactly v1 (expected cost $r\cdot\text{ReviewRate}+\lambda\cdot\text{SilentErrorRate}$ with $r=1$, $\lambda=10$; Brier with $p(c)=(c-0.5)/7$; paired bootstrap over rows; McNemar cross-check).
- All KPIs also reported by source (bank, card), by provider and by `category_source`.

## Per-category thresholds (part 2)

### The decision the threshold makes

At inference the gold label is unknown, so the threshold is keyed by the **predicted** category $\hat y$. A policy is a vector $t_c\in\{0,\dots,7\}$: a row predicted as $c$ with confidence $k$ is reviewed when $k\le t_c$. $t_c=0$ never reviews; $t_c=7$ always reviews. The global policy is $t_c=t$ for every $c$.

Under v1's cost, accepting a row costs $\lambda\,P(\text{wrong}\mid c,k)$ in expectation and reviewing it costs $r$. The Bayes decision is to review when

$$P(\text{wrong}\mid \hat y=c,\ \text{conf}=k) > r/\lambda = 0.1$$

so the KPI itself says what a per-category threshold should do: accept a cell only when its error rate is below 10%. The difficulty is estimating that rate per cell from a few dozen rows.

### Method: empirical-Bayes shrinkage toward the global rate

For each predicted category $c$ and confidence level $k$, with $n_{c,k}$ tune rows of which $e_{c,k}$ are wrong:

- The prior for the cell's error rate is $\text{Beta}(m\,\bar p_k,\ m(1-\bar p_k))$, where $\bar p_k$ is the pooled error rate at confidence $k$ over all categories (with $k\ge 6$ and $k\le 4$ pooled into bands if a level has fewer than 20 rows) and $m$ is the prior strength in pseudo-rows.
- Posterior mean: $\hat p_{c,k} = (e_{c,k}+m\bar p_k)/(n_{c,k}+m)$.
- $t_c$ minimizes the expected cost of category $c$ under the posterior, restricted to threshold form: $\sum_{k\le t} n_{c,k}\,r + \sum_{k>t} n_{c,k}\,\lambda\,\hat p_{c,k}$. Ties go to the lower $t$ (fewer reviews).
- $m=0$ gives raw per-category thresholds (overfits small categories); $m\to\infty$ gives the global threshold. $m$ is chosen from $\{0,2,5,10,20,50,\infty\}$ by grouped cross-validation on the tune half (folds by normalized description, so a description never informs its own threshold), minimizing the category-balanced cost.
- A category with no tune predictions gets the global $t$.
- Card rows enter the counts with their sampling weights normalized to the card share, so a heavily sampled small category does not dominate.

**Reported per category:** tune and test rows, accuracy, $t_c$, review rate, silent errors, and the Clopper-Pearson 95% upper bound on the silent-error rate among accepted rows. Categories are then labelled **reliable** (upper bound below 5%), **normal**, or **unreliable** (point estimate above 10% at every $t_c<7$), which is the list the maintainer asked for.

**Decision rule (same KPIs as v1):** the per-category policy replaces the global $t^\*$ only if, on the test half, it lowers the category-balanced cost, does not raise the silent-error rate, and the paired bootstrap 95% interval of the cost difference excludes 0. Otherwise the global $t^\*$ stays and the per-category table is still reported.

### Why this method (alternatives)

| Method | What it does | Pros | Cons on our data | Decision |
|---|---|---|---|---|
| Global $t^\*$ (v1) | One threshold | Stable, 1 parameter | Reviews reliable categories too often, lets unreliable ones through | Baseline |
| Raw per-category $t_c$ (Mondrian / label-conditional, Vovk 2005, 2012) | Fit each category alone | Simple, exact per-category control in the limit | 5 to 40 rows per category: thresholds are noise | Shown as $m=0$ |
| **Shrinkage toward the global rate** | Beta prior from the pooled rate, strength by CV | Small categories fall back to global, large ones get their own; directly minimizes the v1 cost | Needs CV; no formal guarantee | **Chosen** |
| Clustered thresholds (Ding et al., NeurIPS 2023) | Group categories with similar score behaviour, one threshold per group | Shares data between categories | With about 25 categories and 1 to 7 confidence levels, clusters are unstable; shrinkage gets the same pooling more smoothly | Not used; tiers in the report play this role |
| Risk control with a guarantee (Learn then Test, Angelopoulos et al. 2021; SCRIB, AAAI 2022) | Pick $t_c$ so the upper bound on silent error stays below a target | Finite-sample guarantee per category | With our counts the bounds are wide, so almost every category would be reviewed always; optimizes a different objective than the v1 cost | Reported as the upper bound column, not used to choose |

Assumptions: rows are exchangeable within a category and confidence level (no drift between tune and test months); the model's confidence scale is stable across batches; gold labels are correct. The last month of data and a new merchant mix can break the first.

## Trip categories in production (part 3)

### Rule

The AI chooses only everyday categories. A **trip version** of an everyday category (for example "Trip Restaurants" for "Restaurants") is used only for purchases made on a trip, and the move is made by a rule, never by the AI.

### Data model

- Migration: `categories.trip_version_of INTEGER NULL REFERENCES categories(id) ON DELETE SET NULL`. A non-null value marks the row as the trip version of that everyday category. Only expense leaves under a parent may have it; at most one trip version per everyday category. `APP_SCHEMA_VERSION` moves to the new migration.
- The migration links existing leaves by name inside each workspace: a leaf named `Trip <X>` under a parent, where `<X>` is an expense leaf of the same workspace, gets `trip_version_of = id(<X>)`.
- Settings, categories page: a leaf's edit dialog gets "Trip version of" (a select of everyday expense leaves, or none). Strings in `en.json` and `he.json`.

### Behaviour

1. **AI prompt:** categories with `trip_version_of` set are left out of the list sent to the AI (all providers, all variants).
2. **Mapping after categorization:** after rules, merchant memory, the history vote or the AI decide a row, if `resolveTripMembership` makes it a member of a confirmed trip (manual or during) and its category has a trip version, the row gets the trip version. The source and confidence of the deciding step are kept.
3. **Re-mapping when membership changes:** confirming, editing or deleting a trip, or changing a row's trip assignment, re-runs the mapping for the affected rows in both directions: member and everyday category with a trip version to the trip version; not a member and a trip version to its everyday category. The rule moves a row only between those two categories and does not set `category_decided_at`.
4. **Learning:** merchant memory, correction logs and the history vote store and count the everyday category when a decision lands on a trip version, so trip-only labels never become the household's general knowledge of a merchant.
5. **Trip logic:** `TRAVEL_CATEGORY_NAMES` is replaced by "the row's category is a leaf under the Trips & Travel parent", so trip versions join the needs-a-trip queue and the trip prompt.
6. **Money semantics:** unchanged. Trip versions are ordinary expense leaves; totals, budgets and the Trips page read them as such. They default to `tracking`.

Shared code paths (desktop routes, phone local writes, PC change applier) all go through `applyCategoryDecision`, so learning (4) is implemented there once. The phone needs the APK rebuilt.

## Full-pipeline replay (part 4)

### What it answers

For every gold row: which step decided it (rule, merchant memory, history vote, AI), the category, the confidence, whether it was sent to review, and whether the final category is right, with the same KPIs as the AI-only runs. It also shows what a threshold does over time: an unreviewed wrong answer stays in the history and can decide later rows.

### Feedback model (realistic, chosen by the maintainer)

The replay walks the workspace's transactions in time order, in import batches (one batch per provider and calendar month), on a temporary copy of the database:

1. Start from a copy with all transactions, merchant memory, corrections and categorization rules of the workspace removed. Categories, trips and trip assignments stay. Excluded rows never enter.
2. For each batch: insert its rows uncategorized, then run the production `categorizeWorkspaceTransactions` with the variant and review policy under test.
3. **Review:** a row is reviewed when the policy says so (AI rows: $\text{conf}\le t_{\hat y}$; rows decided by rules, memory or history are not reviewed, as in production). For a reviewed row the replay applies the row's true label as the user would: `applyCategoryDecision` with learning on when the AI was wrong, and the approve path when it was right.
4. Unreviewed rows keep the pipeline's answer, right or wrong, and feed later history votes.
5. **Rules** become active when the maintainer would have created them: each rule is added to the copy right after the batch that contains the first row it matches. This approximates the household's practice of creating a rule while reviewing that row.

True labels: gold rows use the gold label. Non-gold rows (card rows outside the sample) use their stored category, which is the best available label and is reported as such; they are not scored.

### Outputs

- `data/eval/replays/<run-id>/rows.jsonl`: per row the batch, deciding step, category, confidence, reviewed flag, correct flag, and whether a wrong history entry contributed.
- `report.md`: per step (rule, memory, history, AI) the share of rows and the accuracy; KPIs on gold rows; reviews per month over time; silent errors that came from propagated history. Policies compared: global $t=4$, global $t^\*$, per-category $t_c$.
- A per-row table the maintainer can read in the existing review page style (read-only).

### Injection points

`categorizeWorkspaceTransactions` gains optional, benchmark-only options: a prompt variant (default production) and a review policy (default `LOW_CONFIDENCE_MAX`). Production calls pass neither and behave as today.

## Order of work

1. Gold set v2, exclusions, split v2, conventions v2 (tune), harness changes for cards, hidden trip versions, V2 for cards.
2. AI-only runs on tune; choose the final variant; per-category thresholds on tune; one test run of V0 and the final variant; report.
3. Trip categories in production (migration, prompt filter, mapping, re-mapping, learning, settings UI, trip logic).
4. Full-pipeline replay with the final variant and both threshold policies; report.

## Calls made by the designer

The maintainer opted out of further questions; these are the designer's calls, open to override.

- Card rows without an explicit review decision count as kept (the Opus pre-label agreed with every one of them outside the excluded trip).
- A fresh split over bank plus card, rather than reusing v1's halves.
- V2 shows card purchases and refunds by sign.
- Shrinkage strength chosen by grouped CV; risk-control bounds reported, not used to choose.
- Trip re-mapping does not set `category_decided_at`, so it never wins a phone-sync conflict against a user decision.
- Rules in the replay activate after the batch holding their first match.
- Import batches are provider by calendar month.
- Implementation runs through subagents on Claude Opus 5.5 at medium effort (the maintainer's request), one task per subagent, with review between tasks.

## Left to the builder

- Module layout for the replay and the per-category threshold code.
- How the replay copies and resets the database (reuse the benchmark's temp copy helper).
- Report formatting.

## References

- V. Vovk, A. Gammerman, G. Shafer, *Algorithmic Learning in a Random World*, Springer, 2005 (Mondrian conformal predictors). V. Vovk, "Conditional validity of inductive conformal predictors", ACML 2012, PMLR 25:475-490, https://proceedings.mlr.press/v25/vovk12.html
- T. Ding, A. N. Angelopoulos, S. Bates, M. I. Jordan, R. J. Tibshirani, "Class-Conditional Conformal Prediction with Many Classes", NeurIPS 2023, https://arxiv.org/abs/2306.09335
- A. N. Angelopoulos, S. Bates, E. J. Candès, M. I. Jordan, L. Lei, "Learn then Test: Calibrating Predictive Algorithms to Achieve Risk Control", arXiv 2021, https://arxiv.org/abs/2110.01052
- Z. Lin, L. Glass, M. B. Westover, C. Xiao, J. Sun, "SCRIB: Set-Classifier with Class-Specific Risk Bounds for Blackbox Models", AAAI 2022, 36(7):7497-7505, https://doi.org/10.1609/aaai.v36i7.20714
- Y. Geifman, R. El-Yaniv, "Selective Classification for Deep Neural Networks", NeurIPS 2017, https://arxiv.org/abs/1705.08500
- C. Chow, "On optimum recognition error and reject tradeoff", IEEE Trans. Information Theory 16(1), 1970, https://doi.org/10.1109/TIT.1970.1054406 (the cost-based reject rule behind the $r/\lambda$ threshold)
