<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes. APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

# Spent: project context

Shared context for any coding agent (Claude Code, Codex, others) working on this codebase. This file is the single source of truth; `CLAUDE.md` imports it.

## What Spent is

Spent is a local-only home finance analysis app for Israeli households. The user exports transaction files from every bank account and credit card the household uses, loads them into Spent, and Spent categorizes every transaction and turns the combined data into a clear picture of the home's money.

The product goal is to answer three questions for the household:

1. **What comes in?** Salary, side income, investment income, refunds, incoming transfers.
2. **What goes out, and on what?** Spending broken down by category and category group, across all cards and accounts, month over month.
3. **How much do we save?** Income minus expenses (see "Savings" below).

Everything runs on the user's own machine. It is an open-source project meant for self-hosting. The maintainer is based in Israel and builds it for their own household first, then publishes it.

### Core loop

1. **Import.** The user drops `.xls` / `.xlsx` exports from their banks and card companies. Spent auto-detects which institution each file is from, parses it, previews rows, flags duplicates, and commits.
2. **Categorize.** Every new transaction gets a category through a layered pipeline: merchant memory, then a majority vote over the household's own history, then an AI provider for the rest. Low-confidence results are flagged for review.
3. **Analyze.** Home, Budget, Transactions, and Credit Card views show cash flow, category breakdowns, trends, averages, and budget pace.
4. **Correct.** User corrections feed back into merchant memory and future AI prompts, so categorization improves with use.

## Priorities

In order:

1. **Correct numbers.** The analysis is the product. Never double count (see "Money semantics" below), never silently drop rows, and keep income, expenses, and transfers distinct.
2. **Beautiful, comfortable UI.** Do not ship anything that looks rough.
3. **Privacy and security.** All data stays local. Credentials and API keys are encrypted at rest and never logged. Personal transaction files are never committed.
4. **Open-source friendly.** Users can clone, run, and customize without code edits.
5. **Extensibility.** New import templates, banks, and AI providers should be easy to add.

## Sensitive financial data

This repository is public on GitHub, and the working copy sits next to the maintainer's real household finances: bank and card exports in `/transactions/`, and the live database, backups, and debug reports in `/data/`. Both folders are gitignored, but anything copied out of them into a tracked file is published.

Treat all of these as sensitive: account numbers, card last-4 digits, transaction descriptions and merchant names, amounts, dates tied to a merchant, reference or transaction IDs, salary and employer details, export file names (they often embed card digits), and the names of household members.

- **Tests.** Build fixtures from synthetic rows (`scripts/import-workbook-test-helpers.mjs`, `scripts/docs-seed/fake-data.mjs`). Never copy a real row, amount, account number, or file name into a test, not even as an example. New tests must not read from `/transactions/` or `/data/`: they fail for every other contributor and they invite pasting real values into assertions.
- **Plans, specs, and docs** (`docs/`, READMEs, PR descriptions, commit messages, issues). Describe the shape of the data (column headers, formats, edge cases), not its contents. When a real row is the clearest way to explain a bug, rewrite it with invented values that keep the same structure.
- **Screenshots.** Capture only from a workspace seeded with fake data, never from the live database.
- **Logs and debug output.** Never paste real rows into anything that gets committed, shared, or published as an artifact.
- **Before every commit,** read the diff and look for anything that came from a real export. If real data is already in a commit, stop and tell the user. Removing it needs a history rewrite and force push, which only the user can approve.
- **Commit hooks.** `npm run hooks:install` enables `.githooks/`, which runs `scripts/check-sensitive-data.mjs` on every commit. It fingerprints `/transactions/` and the databases in `/data/`, blocks staged lines and commit messages that contain those values, and prints matches masked. `npm run security:sensitive-data` scans the whole tree. Never bypass a block with `SPENT_ALLOW_SENSITIVE=1` or `--no-verify` unless the user confirms it is a false positive.

Import tests build every provider's export from synthetic builders in `scripts/import-workbook-test-helpers.mjs` (`PROVIDER_FIXTURES`). They mirror each real layout with invented values. When a new export variant appears, add a builder there instead of pointing a test at a real file.

## Money semantics

These rules decide whether the analysis is right. Read them before touching imports, kinds, categories, or summaries.

- Every transaction has a `kind`: `expense`, `income`, or `transfer` (`src/server/lib/transfers.ts` `detectKind`).
- **Credit card bill payments in a bank account are `transfer`, not `expense`.** The individual card purchases are already imported from the card file. Counting the bank debit too would double count. Detection uses Hebrew and English card-company patterns (`CREDIT_CARD_PAYMENT_PATTERNS`).
- Positive amounts in a bank account are `income`. Card rows are `expense`.
- **Card refunds are positive `expense` rows.** Card exports list purchases as positive and refunds as negative; the parsers flip the sign (`cardAmountFromExport` in `src/lib/imports/xlsx-parser.js`), never force it negative. Expense summaries sum `-charged_amount`, never `ABS(charged_amount)`, so a refund nets against its category and the month's expenses. A category can net below zero in a month with a refund and no purchase.
- Refunds imported before this fix were stored negative. Re-importing the same card file flips them in place (`src/server/lib/legacy-card-refunds.ts`) instead of adding them again.
- Home cash flow (income vs. expenses) and category breakdowns both use all sources (bank plus cards). See `HOME_CASH_FLOW_SOURCE_TYPE` and `HOME_CATEGORY_SOURCE_TYPE` in `src/server/lib/home-analytics.ts`.
- A `Transfers` category exists for both expense and income. Summaries net it using signed amounts, so outgoing transfers reduce the total.
- Only `completed` transactions count in summaries. `pending` rows are shown but excluded.
- Averages and statistics use completed months only (`getLastCompleteMonthEnd`), so a half-finished month does not skew them.

### Savings

Spent does not track investments themselves (balances, returns, portfolios).

- **Savings = income minus expenses** for a period.
- Expenses must include all household spending: bank expenses plus card purchases. Card bill payments in the bank stay `transfer` so card spending is counted once, from the card files.

**Known issue:** the suggested monthly target in budget suggestions (`getMonthlyBankSpend` in `src/server/db/queries/transactions.ts`) still averages bank expenses only, so it omits card spending and suggests a target that is too low.

### Signed categories and real estate

- A category can be `signed` (counts both ways). For `expense` and `income` rows, `kind` follows the category's kind (`kindForCategory` in `src/lib/category-kind.ts`); `transfer` rows never flip.
- A move into a category of the other kind is refused (`cross_kind_not_signed`) unless the category is signed, or it only restores the row's natural kind (`detectKind`). The check lives in `src/server/lib/category-decisions.ts` and is shared by desktop, phone and the PC change applier.
- Merchant memory hits cross kinds only into signed categories.
- Transactions and trip members carry `naturalKind` (`detectKind`, computed on read). When it differs from `kind`, pickers (`pickerCategories` in `src/lib/category-kind.ts`) list every leaf of the natural kind under "Move back to spending" / "Move back to income"; otherwise the cross-kind section lists only signed leaves. Parent categories never appear there.
- Deleting a signed category resets the rows it flipped to their natural kind. Turning "counts both ways" off is refused (400 `holds-other-kind`) while the category still holds flipped rows.
- The `categorize/apply` cross-kind fallback (a signed category of the other kind) goes through `applyCategoryDecision` with `learn: false`, so it is stored as a user decision and sets `category_decided_at`.
- Real estate: a property has manual entries (`property_entries`) that never reach household income, expenses or savings. `/real-estate` merges them with completed bank rows in the property's linked categories into a monthly ledger (`src/lib/real-estate/ledger.ts`).

### Trips

- A trip is a label on top of a transaction's category, never a category. A restaurant abroad stays `Restaurants` (or its trip version, below) and also belongs to its trip.
- **Trip versions.** An expense leaf with `categories.trip_version_of` set (for example `Trip Restaurants` for `Restaurants`) is that everyday leaf's trip version. The AI never sees trip versions and learning (merchant memory, corrections, history vote) stores the everyday leaf. A rule moves rows: a member of a confirmed trip (manual or during, `tripVersionMemberIds`) goes to the trip version, anything else in a trip version goes back to the everyday leaf. The pipeline applies it after each decision (`src/server/lib/trip-version-mapping.ts`), and every trip write re-runs it in the same transaction through `runTripWrite` in `src/server/trips/remap.ts`, only for the affected rows: the given rows for assignment changes, and for create, edit or delete the rows whose trip version membership differs before and after the write. A rename moves nothing, and a manual label on a row whose membership did not change stays. The move changes only `category_id`, never `category_source`, confidence, `needs_review` or `category_decided_at`.
- Linking a trip version in settings (or clearing the link) does not move rows already filed: they move only when a later categorization or trip write maps them. Settings offer the link only for expense leaves in the `Trips & Travel` group that no trip version points at (`canOfferTripVersion`).
- A travel category is an expense leaf under the top-level `Trips & Travel` group (matched by name, `TRAVEL_PARENT_NAME`), so trip versions join the needs-a-trip queue and the trip prompt. `loadTripTransactions` sets `isTravelCategory` on each row.
- Membership is computed on read by `resolveTripMembership` in `src/lib/trips/membership.ts` (manual, during, before, then the needs-a-trip queue). Only manual decisions are stored, in `trip_assignments`.
- Trip totals use `completed` members only, as `-SUM(charged_amount)`. Pending members are listed but not counted.
- Trip totals exclude the `Transfers` category: those rows are listed but not counted.
- `original_currency` is raw and part of the dedup hash. Normalize it on read with `normalizeCurrency` in `src/lib/currency.ts`; never rewrite it.
- Online merchants that must never look like trips live in `src/lib/trips/online-merchants.ts`.

### Hidden transactions (unused)

`transactions.is_excluded`, the `excluded_merchants` table, and the helpers in `src/server/db/queries/excluded-merchants.ts` come from an unfinished "mark as irrelevant" feature. It was meant to hide the bank's monthly card-bill line, which is now handled by `kind = 'transfer'` detection instead. No UI uses it, imports never apply the rules, and no summary filters on it, so nothing is actually hidden. Do not build on it without asking the user first.

## Stack

- **Next.js 16** with App Router. Server components by default. Client components only where state or interactivity is needed.
- **TypeScript strict mode.** No `any` unless justified with a comment. A few import modules are plain JS with `.d.ts` files (`src/lib/imports/*.js`) so `node --test` can run them directly.
- **shadcn/ui v4 + base-ui.** Uses `base-ui`, not Radix. The `asChild` prop does not exist; use the `render` prop or style the primitive directly. Select `onValueChange` returns `string | null`, not `string`.
- **Tailwind CSS v4.** Uses the `@theme` directive in `globals.css`, not `tailwind.config.js`.
- **better-sqlite3** (WAL mode). It and `israeli-bank-scrapers` must stay in `serverExternalPackages` in `next.config.ts` because native bindings cannot be bundled.
- **TanStack Query** for client data fetching, **Recharts** for charts, **framer-motion** for animation.
- **next-intl** with English (default) and Hebrew (RTL). Locale comes from the `NEXT_LOCALE` cookie. Messages live in `src/i18n/messages/{en,he}.json`. Add every new user-facing string to both files.
- **AI providers:** Claude (`@anthropic-ai/sdk`), OpenAI (Responses API over `fetch`), local Ollama, or none. Cloud requests turn reasoning off (Claude `thinking: {type: "disabled"}`, OpenAI `reasoning.effort: "none"`); Ollama requests send `think: false`.

## Conventions

- No em dashes anywhere in code, comments, docs, or commit messages.
- Conventional commits: `feat:`, `fix:`, `chore:`, `docs:`, `refactor:`.
- Comments only where the why is not obvious.
- Add `import "server-only"` at the top of every file in `src/server/`.
- Every user-data table is scoped by `workspace_id`. Every query must filter by workspace.
- Schema changes go in a new numbered file in `src/server/db/migrations/`. Never edit an applied migration. Migrations run automatically on startup (`src/server/db/migrate.ts`).

## Agent workflow

- Agents may create Git commits without asking first. Commit only working, verified changes (lint and relevant tests pass), keep each commit scoped to one logical change, and never commit files under `/transactions/` or `/data/`.
- Write a clear conventional commit subject and a body that explains what changed and why.
- Do not push, force push, rewrite history, or amend existing commits unless the user explicitly asks.
- Inspect the exact file, function, command, or error the user names before generalizing.
- Prefer direct edits and runnable verification over conceptual advice.
- Preserve existing schema and user-facing terminology unless the user explicitly asks for a rename.
- Use the repo's existing patterns first. Keep changes scoped and avoid unrelated refactors.
- Before changing Next.js code, read the relevant guide in `node_modules/next/dist/docs/`.
- After frontend changes, run the app and check the relevant screen in the browser when feasible, in both English and Hebrew if layout is affected.
- **Never commit, paste, or log real financial data.** Follow "Sensitive financial data" above in code, tests, plans, specs, docs, and commit messages.
- **APK rebuild rule.** Changes to shared UI components, `src/lib/api.ts`, `src/server/api-handlers/`, query or summary code, money semantics, migrations, i18n messages, or `src/lib/phone-sync/` formats require rebuilding the APK (`npm run mobile:apk`) and reinstalling it on the phones. A new migration also requires updating `APP_SCHEMA_VERSION` (the test enforces this). A change to the snapshot or change-file format requires bumping its version.

## Architecture

### Data sources

Setup asks the user to choose a data source mode (`DataSourceMode` in `src/lib/types.ts`):

- **`xlsx` (primary).** File imports. This is the main way the app is used.
- **`scraper` (secondary).** Automated sync through `israeli-bank-scrapers` (Puppeteer) using encrypted bank credentials. Gated by `ENABLE_SCRAPER_SYNC` in `src/lib/features.ts`. It can violate bank Terms of Service, so it stays opt-in.

### Supported import templates

Defined in `src/lib/imports/templates.js` and auto-detected by Hebrew header signatures in `src/lib/imports/template-detector.js`:

| Template | Kind | Institution |
| --- | --- | --- |
| `max_bill` | card | Max |
| `isracard_bill` | card | Isracard |
| `cal_bill` | card | CAL |
| `hapoalim_bank_account` | bank | Bank Hapoalim |
| `leumi_bank_account` | bank | Bank Leumi (older HTML-based `.xls` or newer `.xlsx`) |

Upload limits: 20 files, 15 MB per file, 50 MB total (`src/server/imports/import-upload-limits.ts`).

### Import flow

1. `POST /api/imports/preview`: detects the template per file, parses rows, computes dedup hashes, marks duplicates against the database and within the batch. Returns per-file previews with row issues and file issues (`unsupported`, `ambiguous`, `unreadable`).
2. The user reviews the preview (`src/components/imports/import-preview-panel.tsx`).
3. `POST /api/imports/commit`: inserts rows with count-based dedup (one `sync_runs` row per file), then runs categorization.

### Categorization pipeline

`categorizeWorkspaceTransactions` in `src/server/sync/categorization.ts`, run separately for `expense` and `income`:

0. **Rules** (`src/lib/categorization-rules.ts`, `src/server/db/queries/categorization-rules.ts`): a rule matches the exact normalized description plus the amount rounded to 2 decimals (`amountKey`), within an optional `valid_from` / `valid_until` (inclusive). A hit is filed with `category_source = 'user'` and no `needs_review`, flips `kind` into a signed category of the other kind, and writes no merchant memory. Hits at import leave `category_decided_at` unset; creating a rule with apply-to-past files the source row and past matches through `applyCategoryDecision`, which sets it. Rule-covered rows are excluded from the history vote.
1. **Merchant memory** (`src/server/lib/merchant-memory.ts`): exact normalized-merchant matches from user corrections and approved AI results. A cross-kind hit is allowed only into a signed category.
2. **History majority vote** (`src/server/sync/description-history.ts`): if the normalized description has at least `HISTORY_DATABASE_THRESHOLD` (5) categorized past transactions and a clear winner, use it. Ties or thin history go to AI.
3. **AI** (`src/server/ai/`): remaining rows in batches of 50. The prompt is `PRODUCTION_PROMPT_VARIANT` (V1+V4+V8 from the v2 benchmark: deduped description segments, the other kind's signed leaves offered, and the household's conventions written into its category descriptions). It includes category descriptions, recent user corrections, and matching history. Results carry `ai_confidence` (1 to 7); `ai_confidence <= LOW_CONFIDENCE_MAX` (6) sets `needs_review`.

After each route, results go through the trip version mapping (`mapToTripVersions` in `src/server/lib/trip-version-mapping.ts`) before they are written: a trip member moves to the trip version of its everyday leaf (never a row whose natural kind is not expense), anything else in a trip version moves back. `categorizeWorkspaceTransactions` also takes benchmark-only options (`CategorizationRunOptions`: an injected AI provider, a prompt variant and a review policy) that only the replay (`src/server/eval/replay.ts`) passes; production passes none. The AI's category list for a variant comes from `src/server/ai/variant-categories.ts`, shared with the benchmark runner.

Rules are created from a transaction (create-rule dialog) and listed in `/settings/categories`. Home's Needs attention card reminds `RULE_ENDING_LEAD_DAYS` (30) before a rule's `valid_until`, with extend or dismiss.

`npm run debug:import-classification` prints the routing decision per transaction.

### Categories

- Seeded, per workspace, with descriptions that guide the AI.
- Two-level hierarchy for expenses: parent groups (Food, Transportation, Lifestyle, Home & Bills, Health & Family, Money Movement, Trips & Travel) with seeded leaves. Income categories are flat.
- Users can add, edit, and delete categories. Each category has a `budget_mode` of `budgeted` or `tracking`.

### Workspaces

A workspace is a data scope, not an account. One local user can keep separate workspaces (for example Home and Business). All transactions, categories, budgets, merchant memory, and bank credentials are partitioned by `workspace_id`. AI provider settings are global.

### Setup wizard

`/setup`, flow defined in `src/lib/setup/wizard-flow.ts`. For `xlsx` mode: Source, AI, Import, Stats, Target, Budgets, Done. For `scraper` mode: Source, Connect, AI, Target, Budgets, Done. New workspaces add a Name step first.

### Pages

- `/`: Home, scoped to `?month=YYYY-MM` (defaults to the current month). KPI tiles (income, expenses, net, savings rate with deltas and 6-month averages), 12-month cash-flow chart, where money went, budget pace, averages (selectable month range), needs attention, recent transactions.
- `/budget`: monthly budgets per category with pace tracking.
- `/transactions`: full table with filters, sorting, KPIs, and inline recategorization.
- `/credit-card`: card-only spending view.
- `/trips`: one tab per confirmed trip (totals, category breakdown, daily spend, members), suggested trips, and a Needs a trip queue.
- `/real-estate`: one property (details, monthly ledger table, chart, tiles, manual entries). Read-only on the phone.
- `/settings/*`: general, data (import), bank, AI, categories (plus rules list and statistics review), appearance, phone sync.
- `/settings/phone-sync` (PC only): enable switch, Drive folder path and Check folder, passphrase, status, and the Phones table with per-device counts and errors.
- Phone app (`*.mobile.tsx`): `/`, `/budget`, `/transactions`, `/credit-card`, `/trips` and `/real-estate` reuse the PC components. Write controls other than recategorize and approve are hidden, and there is no Settings. `/onboarding` is phone only (sign in, folder, passphrase, name).

### Key files

- `src/lib/types.ts`: shared types, `BANK_PROVIDERS`, `ImportTemplateType`, `DataSourceMode`.
- `src/lib/imports/`: template definitions, detection, XLSX parsing, batch staging (shared by client and server).
- `src/server/imports/`: preview orchestration, commit, upload limits.
- `src/server/sync/categorization.ts`: the categorization pipeline.
- `src/server/sync/orchestrator.ts`: scraper sync orchestration.
- `src/server/lib/transfers.ts`: transaction kind detection.
- `src/server/lib/home-analytics.ts`, `src/server/db/queries/home.ts`: home page analytics.
- `src/server/lib/transaction-summary.ts`, `summary-categories.ts`: summary math.
- `src/server/lib/budget-suggestions.ts`, `pace.ts`: budget suggestions and pace.
- `src/server/lib/dedup.ts`: SHA-256 hash of stable transaction fields.
- `src/server/lib/encryption.ts`: AES-256-GCM helpers; generates the key file on first use.
- `src/server/db/index.ts`: SQLite singleton (globalThis pattern for HMR safety, WAL mode).
- `src/server/db/queries/transactions.ts`: dedup-on-insert and transaction queries.
- `src/lib/trips/`: trip membership, detection, totals and validation (pure, node-testable).
- `src/server/db/queries/trips.ts`, `src/server/trips/detection.ts`: trip queries and suggestion detection.
- `src/lib/trips/trip-versions.ts`: trip version index and mapping rule (pure). `src/server/lib/trip-version-index.ts`: loads the valid links (`queryTripVersionIndex`), used by every caller. `src/server/lib/trip-version-mapping.ts`: maps pipeline results to trip versions. `src/server/trips/remap.ts`: re-maps rows after trip writes (`runTripWrite`).
- `src/server/ai/factory.ts`: returns `ClaudeProvider`, `OpenAIProvider`, `OllamaProvider`, or null.
- `src/server/ai/prompts.ts`: categorization prompt shared by every provider.
- `src/server/ai/prompt-render.ts`: renders one transaction line of the prompt (production format, plus the structured fields the benchmark variants use).
- `src/server/ai/prompt-variants.ts`: prompt variants for the categorization benchmark; V0 is the production prompt.
- `src/server/eval/`: categorization benchmark: gold set loader (`gold-set.ts`), variant runner (`runner.ts`), and the full-pipeline replay (`replay.ts`), which replays the workspace month by month through the production pipeline on a temp copy of the database.
- `src/lib/categorization-eval/`: pure benchmark logic: tune/test split, KPIs and metrics, retrieval, resource guard, Leumi file matching, threshold sweep and comparison (`report.ts`).
- `scripts/eval-*.mjs`: benchmark command lines (`eval-categorization.mjs`, `eval-sweep.mjs`, `eval-replay.mjs`, `eval-card-exclusions.mjs`), with helpers in `scripts/eval/`.
- `src/lib/ai-models.ts`: Claude and OpenAI model lists and defaults. `src/lib/ollama-model-options.ts`: recommended Ollama models and `DEFAULT_OLLAMA_MODEL`.
- `src/server/api-handlers/`: GET handlers shared by the desktop API routes and the phone router (`src/mobile/router.ts`).
- `src/server/lib/category-decisions.ts`: recategorize and approve writes, shared by the desktop routes, the phone, and the PC change applier. Sets `category_decided_at`. Enforces the signed-category kind rule.
- `src/lib/category-kind.ts`: `kindForCategory`, `pickerCategories`.
- `src/lib/categorization-rules.ts`, `src/server/db/queries/categorization-rules.ts`: rule matching, ending-soon logic, rule queries. API under `src/app/api/rules/`.
- `src/lib/real-estate/`: ledger math, types, validation (pure). `src/server/db/queries/properties.ts`: property, entries, ledger rows. `src/server/api-handlers/real-estate.ts`: shared GET handler. UI in `src/components/real-estate/`, API under `src/app/api/real-estate/`.
- `src/lib/phone-sync/`: shared formats: `crypto.ts` (envelope), `format.ts` (constants and file names), `changes.ts` (change file), `outbox.ts`, `scheduler.ts` (debounce), `schema-version.ts`.
- `src/server/phone-sync/`: PC side: `engine.ts`, `snapshot.ts`, `apply-changes.ts`, `devices.ts`, `folder.ts`, `settings.ts`. Routes under `src/app/api/phone-sync/`.
- `src/mobile/`: phone only: `router.ts`, `local-writes.ts`, `db/` (sql.js), `drive/` (Drive REST client, Google sign-in), `storage/` (secure store, local files, encrypted outbox), `sync/` (sync engine, sidebar block), `boot/`, `onboarding/`.
- `next.config.ts`, `scripts/mobile/`: mobile build target, Turbopack loader, release APK script.
- `capacitor.config.ts`, `android/`: Capacitor Android project.

### Phone app

An Android companion (Capacitor) shows the same pages on a phone from an encrypted copy of the PC database, synced through a Google Drive folder. It is opt-in and off by default. User guide: `docs/phone-app.md`.

- **Mobile build target.** `npm run mobile:build` (`scripts/mobile/build.mjs`) sets `SPENT_TARGET=mobile`, and `next.config.ts` switches to a static export with `distDir: "out-mobile"` and `pageExtensions: ["mobile.tsx", "mobile.ts"]`, so only `*.mobile.tsx` pages and layouts are built. Next writes `.next/` even with a custom export dir, so the script builds in a gitignored shadow project `.mobile-build/` (junctions to `src` and `public`) and copies the result to `out-mobile/`. The always-on service runs from `.next/`, so the mobile build must never write there. The script also passes `.env.mobile` (`NEXT_PUBLIC_SPENT_GOOGLE_WEB_CLIENT_ID`) to the build.
- **Aliases and loader.** The mobile config aliases `server-only` and `fs` to `src/mobile/empty.ts`, `@/server/db/index` to `src/mobile/db/sqljs-db.ts` (sql.js), and `@/server/sync/scheduler` and `@/server/lib/encryption` to stubs in `src/mobile/stubs/`. `scripts/mobile/turbopack-loader.cjs` swaps the same three modules by file path (they are mostly reached through relative imports) and strips `import "server-only"` from `src/server/**`.
- **On-device router.** On the phone, `setApiTransport` (`src/lib/api-transport.ts`) points `src/lib/api.ts` at `handleMobileRequest` in `src/mobile/router.ts`. GET routes call the same `src/server/api-handlers/` functions as the desktop routes, against sql.js. The only writes are recategorize and approve (`src/mobile/local-writes.ts`), which apply locally and queue an outbox entry. Anything else returns 404 `Not available on the phone`.
- **Snapshot.** The PC engine (`src/server/phone-sync/engine.ts`) builds a copy with `VACUUM INTO` (`snapshot.ts`). `bank_credentials` rows stay, but their `credentials_encrypted`, `iv` and `auth_tag` columns are blanked. `settings` and `workspace_settings` keys ending in `_encrypted`, `_iv` or `_auth_tag`, or starting with `phone_sync_`, are deleted. A `phone_sync_meta` table holds `format_version`, `created_at` and per-device `acks`. The copy is encrypted and written to `snapshot.spent.enc` through `snapshot.spent.enc.tmp` and a rename. Drive for desktop uploads it; the PC never talks to Google.
- **Change files.** Each phone keeps an encrypted outbox and uploads it through the Drive REST API as `changes-<deviceId>.spent.enc`. The PC polls the folder, applies entries in `seq` order (`apply-changes.ts`), and acks the last seq per device in the next snapshot. The phone prunes acked entries and re-applies the rest over each fresh snapshot.
- **Conflict rule.** An entry is skipped only when the PC row's `category_decided_at` is later than the entry's `at` (ISO 8601 UTC strings compared as strings), or when the row's dedup hash no longer matches. Import and AI never set `category_decided_at`. Skips are acked and counted per device.
- **Envelope.** `SPNT` magic, format version byte, 16-byte salt and 12-byte IV (the header is authenticated as AAD), then gzip and AES-256-GCM with a PBKDF2-HMAC-SHA256 key at 600,000 iterations. Format versions: the envelope (`FORMAT_VERSION` in `format.ts`), the change file (`formatVersion` in `changes.ts`), and the snapshot (`SNAPSHOT_FORMAT_VERSION` in `snapshot.ts`).
- **Sync timing.** `DEBOUNCE_MS = 30_000` and `MAX_WAIT_MS = 120_000` (`src/lib/phone-sync/scheduler.ts`) on both sides. The PC also checks for local writes every `LOCAL_CHANGE_CHECK_MS = 5_000` and polls change files every `CHANGE_POLL_MS = 120_000` (`engine.ts`). The phone syncs on open, on foreground, on the Sync button, and after the debounce. There is no background sync and no polling on the phone.
- **Schema check.** `APP_SCHEMA_VERSION` (the newest migration file name) and `MIN_SNAPSHOT_SCHEMA_VERSION` live in `src/lib/phone-sync/schema-version.ts`. The phone refuses a snapshot from a newer schema (`update_phone_app`) or one older than its minimum (`update_pc`), and keeps its current copy. `MIN_SNAPSHOT_SCHEMA_VERSION` is `030_trip_versions.sql` (the category queries read `categories.trip_version_of`), so the PC and the phone app must be updated together.
- **Capacitor.** `capacitor.config.ts` (`appId: "dev.spent.app"`, `webDir: "out-mobile"`) and the committed `android/` project. Plugins: `@capacitor/filesystem`, `@capacitor/app`, `@capgo/capacitor-social-login` (Google sign-in with the full Drive scope; `MainActivity` implements `ModifiedMainActivityForSocialLoginPlugin`), and `capacitor-secure-storage-plugin` (Android Keystore). The manifest sets `allowBackup="false"`. `npm run mobile:sync` runs the build plus `cap sync android`. `npm run mobile:apk` then runs `scripts/mobile/assemble-release.mjs`, which reads `SPENT_KEYSTORE_PATH`, `SPENT_KEYSTORE_PASSWORD`, `SPENT_KEY_ALIAS` and `SPENT_KEY_PASSWORD`. Never commit a keystore, `.env.mobile`, or `android/local.properties`.

### Adding a new import template

1. Add the type to `ImportTemplateType` in `src/lib/types.ts`.
2. Add a definition to `IMPORT_TEMPLATE_DEFINITIONS` in `src/lib/imports/templates.js`.
3. Add a header signature to `IMPORT_SIGNATURES` in `src/lib/imports/template-detector.js`. Make sure it does not collide with existing signatures (ambiguous matches are rejected).
4. Add a parser branch in `src/lib/imports/xlsx-parser.js`.
5. Register the provider in `src/lib/transaction-source-types.ts` (card or bank). For bank templates, also add it to `BANK_PROVIDERS_SET` in `src/server/lib/transfers.ts` so income and card-payment detection work.
6. Add tests in `scripts/test-import-*.mjs` using synthetic rows, then run `npm run test:imports`.

### Adding a new scraper bank

1. Add it to `BANK_PROVIDERS` in `src/lib/types.ts` with its credential field schema.
2. Map it to the `CompanyTypes` enum in `PROVIDER_MAP` in `src/server/scrapers/index.ts`.
3. Register it in `src/lib/transaction-source-types.ts` and, for banks, `src/server/lib/transfers.ts`.
4. Set `enabled: true`.

### Adding a new AI provider

1. Add its id to `AIProviderId` in `src/lib/types.ts`, and its model list to `src/lib/ai-models.ts` if it is a cloud API.
2. Implement the `AIProvider` interface from `src/server/ai/types.ts`. Turn reasoning off in the request.
3. Add it to `createAIProvider()` in `src/server/ai/factory.ts`, and its error messages to `friendlyAIError` in `src/server/sync/categorization.ts`.
4. Add the option to `src/components/setup/ai-step.tsx` and `src/components/settings/ai-section.tsx`, with strings in both locale files.
5. Handle its settings keys in `src/app/api/setup/ai/route.ts`. Store an API key as an encrypted triple whose keys end in `_encrypted`, `_iv` and `_auth_tag`, so the phone snapshot strips it.

## Running and testing

```bash
npm run dev              # dev server on 127.0.0.1:3000
npm run lint
npm run test:imports     # template detection, parsers, preview orchestration
npm run test:logic       # categorization, review filter, analytics, setup logic
npm run test:phone-sync  # phone sync: crypto, snapshot, change apply, router, handler parity, engines
npm run test:eval        # categorization benchmark: split, metrics, prompt variants, runner, CLI, sweep (synthetic data only)
npm run eval:categorization  # benchmark prompt variants on the gold set; reads a read-only copy of the database, writes to data/eval/; cloud providers only with --provider and an env API key
npm run eval:sweep       # threshold sweep and paired comparison over saved benchmark runs (variant@run-id entries); no model calls, writes into data/eval/runs/
npm run eval:replay      # replay the full categorization pipeline month by month on a temp copy of the database; writes data/eval/replays/
npm run seed:demo        # add or replace a "Demo" workspace with synthetic data (SPENT_DATA_DIR for a separate DB)
npm run mobile:build     # phone static export into out-mobile/ (never touches .next/)
npm run mobile:sync      # mobile:build plus cap sync android
npm run mobile:apk       # mobile:sync plus a signed release APK (JDK 21, Android SDK, SPENT_KEYSTORE_* env vars)
```

Tests are plain `node --test` scripts in `scripts/`. `scripts/test-*` is gitignored by default except the tracked ones, so local scratch tests stay out of the repo.

To test imports end to end, use the Import button on the Home page (`src/components/dashboard/import-xlsx-button.tsx`) with export files from a supported institution.

To reset local state, delete `data/spent.db*` and `data/.encryption-key`.

## Known quirks

- Israeli exports are Hebrew, often with RTL marks and merged header rows. Detection strips `‎` / `‏` and normalizes whitespace before matching.
- The older Leumi "xls" export is actually HTML, not a real workbook. The newer Leumi export is a real `.xlsx` with renamed headers (`אסמכתה`, `חובה`, `זכות`), Excel date serials, and a longer account number; the parser maps columns by header and reduces the account to the older `NNN-NNNNNN/NN` form so both exports share one account and one dedup hash.
- Leumi `memo` is `הערה · מידע נוסף` (the note column, then the extra-info column, joined with ` · `). `מידע נוסף` often holds the payee. Re-importing a file fills a stored memo that is empty (so Leumi rows imported before this change get the new memo) and never overwrites a non-empty memo. `memo` is not part of the dedup hash, so the re-import adds no rows.
- Privacy: the Leumi payee text from `מידע נוסף` now reaches the AI categorization prompt through the memo, including Claude or OpenAI when one is configured as the AI provider.
- Card bills include installment purchases (`type: installments`) and foreign currency rows where `originalAmount` and `chargedAmount` differ.
- **Known issue: later installments can dedupe away.** An installment purchase repeats in every monthly card file with the same purchase date, merchant and original amount. The payment number ("N of M") only appears in a notes column, and no parser sets `installmentNumber` / `installmentTotal` yet, so payments 2 to M hash the same as payment 1 and are skipped as duplicates. Fixing it needs the real notes format per export, and care so statement rows still dedupe against already stored rows.
- `identifier` is not reliably unique across institutions. Dedup uses a composite hash plus a per-hash count, so importing the same file twice is safe and genuine identical purchases on the same day are kept.
- `israeli-bank-scrapers` runs Puppeteer with a hardcoded Asia/Jerusalem timezone. Most banks except OneZero do not support 2FA. Some (Yahav) only return 6 months of history.
- Default models: `claude-haiku-5-5` (Claude), `gpt-6-luna` (OpenAI) and `qwen3.5:9b` (Ollama). The cloud lists are in `src/lib/ai-models.ts`; only list a model whose provider code knows how to turn its reasoning off. A stored model that is no longer listed falls back to the default.

## Out of scope for now

- Transaction exports (CSV, OFX).
- Multi-user support and auth.
- Hosted or cloud deployment.

## History

The original design spec (`~/.claude/plans/personal-finance-tracker-cozy-reef.md`) described a scraper-first app. The project has since moved to file imports as the primary data source, with workspaces, budgets, Hebrew UI, and editable categories added along the way. Trust the code and this file over the original spec.
