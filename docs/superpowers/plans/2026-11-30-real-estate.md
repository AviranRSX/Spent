# Real Estate Tracking Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Track a rental property in Spent: a `/real-estate` page merging manual history with bank rows, signed ("counts both ways") categories so rent nets positive and negative rows, and dated description-and-amount categorization rules with an ending-soon reminder on Home.

**Architecture:** One migration adds `categories.signed`, `properties`, `property_categories`, `property_entries` and `categorization_rules`. Pure logic (kind rule, rule matching, ledger math, validation) lives in `src/lib/` and is node-testable; server queries in `src/server/db/queries/`; one GET handler shared by desktop and phone; desktop-only write routes.

**Tech Stack:** Next.js 16 App Router, TypeScript strict, better-sqlite3 (sql.js on phone), TanStack Query, Recharts, next-intl, `node --test`.

**Spec:** `docs/superpowers/specs/2026-11-30-real-estate-design.md`

## Global Constraints

- Read the relevant guide in `node_modules/next/dist/docs/` before touching Next.js route or page code.
- `import "server-only"` at the top of every new file in `src/server/`.
- Every query filters by `workspace_id`.
- No em dashes anywhere. Conventional commits. Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Every new user-facing string goes in both `src/i18n/messages/en.json` and `he.json`. `Rent` is `שכר דירה` in Hebrew.
- Tests use synthetic values only. Never read `/transactions/` or `/data/` in tests. Amounts in tests: check `6000`, rebate `-500`, refund `-1200`, mortgage `-7000`.
- New tracked test files need a `!scripts/<name>` line in `.gitignore` (it ignores `scripts/test-*`).
- base-ui, not Radix: no `asChild`. Select `onValueChange` gives `string | null`.
- Summaries count `completed` rows only. Income sums signed `charged_amount`; expenses sum `-charged_amount`; never `ABS`.
- Rule amounts compare rounded to 2 decimals. Ending-soon lead time: 30 days.
- After the last task: tell the user to rebuild and reinstall the APK (`npm run mobile:apk`).

## Review Focus

- A row categorized into a signed category of the other kind, then moved back to a normal category of its original kind, must end with its original kind (household income and expenses return to exactly what they were). Test in Task 2.
- A float amount like `5999.999999` from an import must match a rule saved as `6000`; `6000.01` must not. Test in Task 3.
- A bank row in a property category dated before the property's purchase date must still appear on the page (the month range extends back), never be dropped. Test in Task 5.
- Deleting a category linked to a rule or property must not break the page or the categorizer: the rule and link cascade away and the page renders without that role. Test in Task 6.
- A phone running the new build against a PC snapshot from before migration 029 must refuse it (`update_pc`) instead of crashing on `categories.signed`. Covered by raising `MIN_SNAPSHOT_SCHEMA_VERSION` in Task 1 and its existing test.

---

### Task 1: Migration and schema version

**Files:**
- Create: `src/server/db/migrations/029_real_estate.sql`
- Modify: `src/lib/phone-sync/schema-version.ts`
- Create: `scripts/test-real-estate-db.mjs` (DB test harness copied from the top of `scripts/test-trips-db.mjs`: `registerHooks`, temp `SPENT_DATA_DIR` under `.tmp-tests`, `test.after` cleanup)
- Modify: `package.json` (`test:logic` adds `scripts/test-real-estate.mjs scripts/test-real-estate-db.mjs`), `.gitignore` (`!scripts/test-real-estate.mjs`, `!scripts/test-real-estate-db.mjs`)

**Interfaces:**
- Produces: tables and columns exactly as in the spec's "Data model" and "Categorization rules" SQL blocks (`categories.signed`, `properties`, `property_categories`, `property_entries` with index, `categorization_rules` with `valid_from`, `valid_until`, `end_dismissed`, UNIQUE and CHECK). No seeding.
- Produces: `APP_SCHEMA_VERSION = "029_real_estate.sql"`, `MIN_SNAPSHOT_SCHEMA_VERSION = "029_real_estate.sql"`.

- [ ] **Step 1: Write the failing test** `migration 029 adds real estate tables and categories.signed`: after `getDb()`, `PRAGMA table_info(categories)` has `signed` with default `0`; `sqlite_master` has `properties`, `property_categories`, `property_entries`, `categorization_rules`; inserting a second rule with the same `(workspace_id, merchant_key, amount)` throws; inserting `valid_from = '2027-01-01', valid_until = '2026-01-01'` throws.
- [ ] **Step 2: Run** `node --conditions react-server --experimental-transform-types --test scripts/test-real-estate-db.mjs`. Expected: FAIL (no such column / table).
- [ ] **Step 3: Write the migration and bump both schema constants.**
- [ ] **Step 4: Run** the test again and `npm run test:phone-sync`. Expected: PASS (the schema-version test checks the newest file name).
- [ ] **Step 5: Commit** `feat: add real estate and categorization rule tables`.

### Task 2: Signed categories and the kind-follows-category rule

**Files:**
- Create: `src/lib/category-kind.ts`
- Modify: `src/lib/types.ts` (`Category` gains `signed: boolean`)
- Modify: `src/server/db/queries/categories.ts` (select `signed`, map 0/1 to boolean in one `toCategory` helper used by every `CATEGORY_COLUMNS` reader; add `updateCategorySigned(workspaceId, id, signed: boolean): boolean`)
- Modify: `src/server/lib/category-decisions.ts`
- Modify: `src/server/db/queries/budgets.ts:107` (`ABS(charged_amount)` becomes `charged_amount`)
- Modify: `src/app/api/categories/[id]/route.ts` (PATCH accepts `signed?: boolean`), `src/lib/api.ts` (`updateCategorySigned(id, signed)`)
- Modify: `src/components/settings/category-detail-sheet.tsx` (a "Counts both ways" `Switch` with a one-line hint), both locale files
- Test: `scripts/test-real-estate.mjs` (pure), `scripts/test-real-estate-db.mjs`

**Interfaces:**
- Produces: `kindForCategory(rowKind: TransactionKind, categoryKind: CategoryKind): TransactionKind` (transfer stays transfer; otherwise the category's kind).
- Produces: `pickerCategories(rowKind: "expense" | "income", sameKind: Category[], otherKind: Category[]): { same: Category[]; crossKind: Category[] }` (`crossKind` = signed categories of the other kind).
- Produces: `applyCategoryDecision(workspaceId, transactionId, categoryId, opts: { decidedAt?: string; learn: boolean }): { ok: true } | { ok: false; reason: "not_found" | "category_not_found" }` in `category-decisions.ts`. Sets category, `category_source = 'user'`, clears `needs_review`, sets `category_decided_at`, sets `kind` via `kindForCategory` + `setTransactionKind`, and only when `learn` writes merchant memory and the correction. `applyUserCategory` becomes `applyCategoryDecision(..., { decidedAt, learn: true })` with its signature unchanged, so the desktop route, phone local write and PC change applier all get the kind rule.
- Produces: `updateCategorySigned` server query and client `updateCategorySigned(id: number, signed: boolean)`.

- [ ] **Step 1: Write failing pure tests**: `kindForCategory("expense","income") === "income"`, `("income","expense") === "expense"`, `("transfer","income") === "transfer"`; `pickerCategories("expense", [Groceries], [Salary, Rent(signed)])` gives `crossKind` = `[Rent]` only.
- [ ] **Step 2: Write failing DB tests** in a workspace with a signed income `Rent` and expense `Groceries`: (a) an expense row of `-500` recategorized to `Rent` has `kind = 'income'`, `charged_amount = -500`; `getCashFlow` income drops by 500, expenses drop by 500, net equal to before. (b) Moving it back to `Groceries` restores `kind = 'expense'` and the original cash flow. (c) A `transfer` row recategorized to `Rent` keeps `kind = 'transfer'`. (d) `applyCategoryDecision(..., { learn: false })` leaves `merchant_categories` without that description.
- [ ] **Step 3: Run** `npm run test:logic`. Expected: FAIL.
- [ ] **Step 4: Implement** the pure module, the `signed` mapping, `applyCategoryDecision`, the budgets fix, the PATCH field and the switch.
- [ ] **Step 5: Run** `npm run test:logic && npm run test:phone-sync && npm run lint`. Expected: PASS (phone decision and apply tests confirm parity).
- [ ] **Step 6: Commit** `feat: let a category count both ways so a row's kind follows it`.

### Task 3: Categorization rules (storage, matching, pipeline)

**Files:**
- Create: `src/lib/categorization-rules.ts` (pure)
- Create: `src/server/db/queries/categorization-rules.ts`
- Modify: `src/server/sync/categorization.ts` (rule step before merchant memory; signed cross-kind memory hits)
- Modify: `src/server/db/queries/transactions.ts` (`batchUpdateCategoriesWithKind(workspaceId, updates: { id: number; categoryId: number; kind: TransactionKind }[])`)
- Test: `scripts/test-real-estate.mjs`, `scripts/test-real-estate-db.mjs`

**Interfaces:**
- Produces (pure): `interface CategorizationRule { id: number; merchantKey: string; amount: number; categoryId: number; validFrom: string | null; validUntil: string | null; endDismissed: boolean; createdAt: string }`; `amountKey(n: number): string` (`n.toFixed(2)`, with `-0.00` normalized to `0.00`); `ruleMatches(rule, row: { merchantKey: string; chargedAmount: number; date: string }): boolean`; `isRuleEndingSoon(rule, today: string, leadDays = 30): boolean` (`validUntil` set, not dismissed, `today >= validUntil - leadDays`; stays true after `validUntil`).
- Produces (server): `listRules(workspaceId): CategorizationRule[]`; `findMatchingRule(workspaceId, description: string, chargedAmount: number, date: string): CategorizationRule | null`; `createRule(workspaceId, input: { transactionId: number; categoryId: number; validFrom: string | null; validUntil: string | null; applyToPast: boolean }): { rule: CategorizationRule; applied: number }` (key and amount taken from the transaction; with `applyToPast`, every matching row in range gets `applyCategoryDecision(..., { learn: false })`; the source transaction always does); `countRuleMatches(workspaceId, transactionId, validFrom, validUntil): number`; `extendRule(workspaceId, id, validUntil: string): boolean` (also clears `end_dismissed`); `dismissRuleEnd(workspaceId, id): boolean`; `deleteRule(workspaceId, id): boolean`; `getEndingRules(workspaceId, today: string): EndingRule[]` where `EndingRule = { id; description: string; amount: number; categoryId: number; categoryName: string; validUntil: string }` (description from the newest matching transaction, falling back to the key).
- Merchant keys use `normalizeMerchant` from `src/server/lib/merchant-memory.ts`.

- [ ] **Step 1: Write failing pure tests**: `amountKey(5999.999999) === amountKey(6000)`, `amountKey(6000.01) !== amountKey(6000)`; `ruleMatches` false outside `validFrom`/`validUntil` (both inclusive), false for a different amount or key; `isRuleEndingSoon` with `validUntil = 2028-03-31`: false on `2028-02-29`, true on `2028-03-01` and on `2028-04-15`, false when dismissed.
- [ ] **Step 2: Write failing DB tests**: (a) a rule (`mobile check deposit`, `6000`, Rent) plus merchant memory sending the same description to `Investment Income`: categorizing a new uncategorized `6000` row picks `Rent`, a `6100` row with that description picks `Investment Income`. (b) A rule for `standing order` `-500` into signed income `Rent`: a new expense row matches, ends `kind = 'income'`, `category_source = 'user'`, `needs_review = 0`, and no merchant memory row is written. (c) A cross-kind merchant memory hit into a signed category is applied and flips kind; into an unsigned category it is still skipped. (d) `createRule` with `applyToPast: false` changes only the source row; with `true` it changes every in-range match and reports the count.
- [ ] **Step 3: Run** `npm run test:logic`. Expected: FAIL.
- [ ] **Step 4: Implement.** In `categorizeWorkspaceTransactions`, for each kind, run rules first over `allTxns` (exclude hits from memory, history and AI), apply with `batchUpdateCategoriesWithKind`, emit a `stage` event `"rule-hit"`. In the memory step accept `memory.kind !== kind` only when the remembered category is signed, and set the kind.
- [ ] **Step 5: Run** `npm run test:logic && npm run lint`. Expected: PASS.
- [ ] **Step 6: Commit** `feat: add dated description-and-amount categorization rules`.

### Task 4: Cross-kind pickers, rule dialog, rules list, ending-soon reminder

**Files:**
- Create: `src/app/api/rules/route.ts` (GET list; POST create), `src/app/api/rules/[id]/route.ts` (PATCH `{ validUntil }` extends, PATCH `{ endDismissed: true }` dismisses; DELETE), `src/app/api/rules/preview/route.ts` (GET `?transactionId=&validFrom=&validUntil=` returns `{ matchCount }`)
- Create: `src/components/transactions/create-rule-dialog.tsx`, `src/components/settings/rules-list.tsx`
- Modify: `src/lib/api.ts` (`getRules`, `createRule`, `previewRule`, `extendRule`, `dismissRuleEnd`, `deleteRule`)
- Modify: every transaction category picker to show `pickerCategories(...).crossKind` under a heading ("Counts as income" / "Counts as spending"): `src/components/dashboard/transactions-table.tsx`, `src/components/dashboard/budget-detail-sheet.tsx`, `src/components/dashboard/categorize-review-dialog.tsx`, `src/components/trips/trip-member-category-picker.tsx`, `src/components/credit-card/credit-card-page.tsx` (where it picks a category for a row)
- Modify: `src/components/dashboard/transactions-table.tsx` (row action "Always categorize like this…" opens the dialog; hidden when `IS_MOBILE`)
- Modify: `src/app/settings/categories` page (render `RulesList` below categories)
- Modify: `src/lib/types.ts` (`HomeNeedsAttention` gains `endingRules: EndingRule[]`, `EndingRule` moved here and re-exported from the server module), `src/server/db/queries/home.ts` (`getNeedsAttentionCounts` fills `endingRules` with `getEndingRules(workspaceId, today)`), `src/components/home/needs-attention-card.tsx` (ending rules listed after the queue rows, with Extend (date input) and Let it end buttons, both hidden when `IS_MOBILE`; count toward "all clear")
- Modify: both locale files
- Test: `scripts/test-real-estate-db.mjs`, `scripts/test-phone-sync-handlers.mjs` if it snapshots the home payload shape

**Interfaces:**
- Consumes: Task 3 server functions; Task 2 `pickerCategories`.
- Produces: dialog fields: category (picker incl. cross-kind), valid from (default empty), valid until (default empty), "Also apply to N matching past rows" checkbox (default on, N from `previewRule`).

- [ ] **Step 1: Write failing DB test**: `getNeedsAttentionCounts` returns the rule in `endingRules` from 30 days before its end, still after the end, and not after `dismissRuleEnd` or after `extendRule` to a date more than 30 days away.
- [ ] **Step 2: Run** `npm run test:logic`. Expected: FAIL.
- [ ] **Step 3: Implement** routes (validate ids, `YYYY-MM-DD` dates, `validUntil >= validFrom`; 400 otherwise), client API, pickers, dialog, rules list (description, amount, category, dates, ending-soon badge, extend, delete), needs-attention section, strings.
- [ ] **Step 4: Run** `npm run test:logic && npm run test:phone-sync && npm run lint`. Expected: PASS.
- [ ] **Step 5: Check in the browser** (`npm run dev`, Demo workspace, English and Hebrew): an expense row's picker shows a signed income category under the heading; creating a rule from a row updates matching rows; a rule ending within 30 days shows on Home and Extend removes it.
- [ ] **Step 6: Commit** `feat: create rules from a transaction and remind before they end`.

### Task 5: Property ledger math (pure)

**Files:**
- Create: `src/lib/real-estate/ledger.ts`, `src/lib/real-estate/validation.ts`
- Test: `scripts/test-real-estate.mjs`

**Interfaces:**
- Produces: `type LedgerRole = "purchase" | "mortgage" | "rent" | "expense"`; `interface LedgerRow { id: number; source: "bank" | "manual"; date: string; amount: number; role: LedgerRole; description: string | null }`; `interface LedgerMonth { month: string; purchase: number; mortgage: number; rent: number; expense: number; balance: number; cumulative: number; rows: LedgerRow[] }`; `interface PropertyLedger { totals: { purchase: number; mortgage: number; rent: number; expense: number; balance: number }; months: LedgerMonth[] }`.
- Produces: `buildPropertyLedger(rows: LedgerRow[], purchaseDate: string | null, today: string): PropertyLedger`. Months run from the earlier of the purchase month and the earliest row's month to `today`'s month, every month present (zeros allowed). Amounts are signed as given. `balance` = sum of the month; `cumulative` = running sum. Totals are signed sums per role.
- Produces: `parseEntryInput(body: unknown): { ok: true; value: { date: string; type: LedgerRole; amount: number; description: string | null } } | { ok: false; error: string }` (valid `YYYY-MM-DD`, known type, finite non-zero amount).

- [ ] **Step 1: Write failing tests**: rent `+6000` and `-500` in one month gives `rent = 5500`; months with no rows appear with zeros; a bank row dated before the purchase date extends the range back and is counted; `cumulative` includes purchase entries; `parseEntryInput` rejects `amount: 0`, `type: "other"`, `date: "2026-13-01"`.
- [ ] **Step 2: Run** `npm run test:logic`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm run test:logic`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: compute a property's monthly ledger`.

### Task 6: Property queries, handler and routes

**Files:**
- Create: `src/server/db/queries/properties.ts`, `src/server/api-handlers/real-estate.ts`
- Create: `src/app/api/real-estate/route.ts` (GET via handler; POST create property `{ name, purchaseDate }`; PATCH `{ name?, purchaseDate?, details? }`), `src/app/api/real-estate/entries/route.ts` (POST), `src/app/api/real-estate/entries/[id]/route.ts` (PATCH, DELETE)
- Modify: `src/mobile/router.ts` (register `/api/real-estate` GET), `src/lib/api.ts` (`getRealEstate`, `createProperty`, `updateProperty`, `addPropertyEntry`, `updatePropertyEntry`, `deletePropertyEntry`), `scripts/docs-seed/` demo seed and `scripts/seed-demo-workspace.mjs` (a property with fake purchase, mortgage and rent entries and a few fake bank rows in its categories)
- Test: `scripts/test-real-estate-db.mjs`, `scripts/test-phone-sync-router.mjs` (route reachable on the phone)

**Interfaces:**
- Consumes: Task 5 `buildPropertyLedger`, `parseEntryInput`.
- Produces: `getProperty(workspaceId): Property | null` (first property; `Property = { id; name; purchaseDate: string | null; details: { label: string; value: string }[] }`); `createProperty(workspaceId, { name, purchaseDate }): Property` (in one transaction: `ensureCategory` for expense parent `Real Estate`, leaves `Mortgage` and `Property Expenses` under it, income `Rent` with `signed = 1`, all `tracking`, AI descriptions from the spec; links roles `rent`, `mortgage`, `expense`); `updateProperty(...)`; entry CRUD scoped by workspace; `getPropertyLedgerRows(workspaceId, propertyId): LedgerRow[]` (completed bank rows whose category is linked, any `expense`/`income` kind, role from the link, plus manual entries); handler `getRealEstateHandler(ctx)` returns `{ property: Property | null; ledger: PropertyLedger | null }`.

- [ ] **Step 1: Write failing DB tests**: `createProperty` creates the four categories once (calling it in a workspace that already has `Rent` reuses it and marks it signed) and the three links; ledger rows include a completed `Rent` bank row and a manual entry, exclude a pending row; deleting the `Mortgage` category removes its link and `getRealEstateHandler` still returns a ledger; all queries ignore another workspace's property.
- [ ] **Step 2: Run** `npm run test:logic && npm run test:phone-sync`. Expected: FAIL.
- [ ] **Step 3: Implement** queries, handler, routes (validation 400s), router entry, client API, demo seed.
- [ ] **Step 4: Run** `npm run test:logic && npm run test:phone-sync && npm run lint`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: store a property, its manual entries and its ledger API`.

### Task 7: Real estate page (desktop and phone)

**Files:**
- Create: `src/app/real-estate/page.tsx`, `src/app/real-estate/page.mobile.tsx` (same shape as the Trips pages)
- Create: `src/components/real-estate/real-estate-page.tsx`, `property-tiles.tsx`, `property-chart.tsx`, `property-month-table.tsx`, `property-entries.tsx`, `property-details.tsx`, `property-empty-state.tsx`
- Modify: `src/components/layout/app-sidebar.tsx` (nav item after Trips, `labelKey: "realEstate"`, a lucide house icon), both locale files (en "Real estate", he "נדל\"ן", plus category names `Real Estate`, `Mortgage`, `Property Expenses`, `Rent` = `שכר דירה` under `categoriesSeeded`)

**Interfaces:**
- Consumes: Task 6 client API and handler payload.

Layout per the spec's "The page" sketch: header with name and "since" month; five tiles (purchase costs, mortgage paid, net rent, property expenses, balance); Recharts monthly rent and mortgage bars with a cumulative line; month table (Month, Mortgage, Rent, Expenses, Balance, Cumulative) whose rows expand to their entries with a bank or manual badge and a link to the transaction; purchase costs list; property details list (editable on desktop); manual entries add, edit, delete on desktop only (`IS_MOBILE` hides them). Empty state creates the property (name, purchase date).

- [ ] **Step 1: Implement** the page and components following Trips and Home styling.
- [ ] **Step 2: Run** `npm run lint` and `npm run mobile:build`. Expected: both succeed (the mobile build includes `page.mobile.tsx`).
- [ ] **Step 3: Check in the browser** with the Demo workspace in English and Hebrew: tiles, chart, table expand, add and delete an entry, empty state in a fresh workspace, RTL layout.
- [ ] **Step 4: Commit** `feat: add the real estate page`.

### Task 8: Load the maintainer's history (local only, nothing committed)

Done against the live database with a script in the session scratchpad, never in the repo. Back up `data/spent.db` first (copy to `data/backups/`). Read real values only from the workbook's balance sheet; skip its tenant sheets.

- [ ] **Step 1:** Create the property through `createProperty` with the purchase date the workbook implies, and put the property details into `details`.
- [ ] **Step 2:** Add `purchase` entries for the purchase costs, and `mortgage` and `rent` entries for every month before the first month the bank imports cover. Add dated property expenses as `expense` entries, except one already present in a card import.
- [ ] **Step 3:** For any one-off rent refund that arrived as a bank debit with the wrong kind, set its `kind` to `expense` (`setTransactionKind`), then recategorize it to `Rent`.
- [ ] **Step 4:** Recategorize mortgage debits to `Mortgage` and any property-related card charges to `Property Expenses` with `applyUserCategory`.
- [ ] **Step 5:** Past rent check deposits and rebate standing orders to `Rent` with `applyCategoryDecision(..., { learn: false })`. Create rules for the current check amount (one per check-deposit description variant seen) and the current rebate, valid until the lease end date the user gave, with no start date.
- [ ] **Step 6:** Verify on the page: from the cutover month on, each month's rent matches the workbook, allowing for one-offs that span months (compare their combined total) and any month imported twice. Report the comparison to the user in chat only.

### Task 9: Docs and wrap-up

**Files:**
- Modify: `AGENTS.md` (Money semantics: signed categories and the kind rule; Categorization pipeline: rules as step 0; Pages: `/real-estate`; Key files: new modules)

- [ ] **Step 1:** Update `AGENTS.md`.
- [ ] **Step 2: Run** `npm run lint && npm run test:logic && npm run test:imports && npm run test:phone-sync`. Expected: all PASS.
- [ ] **Step 3: Commit** `docs: describe real estate tracking and categorization rules`.
- [ ] **Step 4:** Tell the user to rebuild and reinstall the APK (`npm run mobile:apk`).
