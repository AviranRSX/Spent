# Real estate tracking: design

Date: 2026-11-30
Status: approved

All amounts in this document are invented. They keep the shape of the real data, not its values.

## Why

The household owns a rental apartment. Until now its money was tracked by hand in a separate workbook, one row per month since the purchase: mortgage paid, rent received, the month's balance, plus one-time purchase costs and occasional property expenses. Spent's own data starts long after the purchase, so the apartment's history is missing, and the apartment's bank rows that Spent does have are scattered across generic categories (the mortgage under Bills & Utilities, the rent check under Investment Income, a monthly rent rebate under Bills & Utilities).

The user wants Spent to replace the workbook:

1. See the apartment as an investment: total purchase cost, mortgage paid, net rent, property expenses, and the running balance since the purchase, month by month.
2. Keep the household numbers honest: the apartment's money is part of the household's real cash flow, but it is shown as its own thing instead of being mixed into bills and investment income.
3. Keep tracking going forward with no extra work: imports keep bringing in the mortgage and rent rows, and the categorizer files them the way the user chose.

## Goals

- A `Real Estate` expense category group (leaves `Mortgage`, `Property Expenses`) and a flat income category `Rent` (Hebrew: `שכר דירה`).
- `Rent` counts both directions. Rent is the sum of several rows per month, positive and negative. Example: a tenant check of +6,000 into one bank and a standing order of -500 back to the tenant from another bank give a month's rent of 5,500. A one-off refund to a departing tenant (-1,200) is also a `Rent` row and lowers that month's rent.
- A `/real-estate` page with the full history since the purchase, combining manual entries (history from before Spent's data, and anything not in the bank) with the bank rows in the property's categories.
- The phone app shows the page read only.
- Household net per month does not change because of this feature. Moving rows between categories never changes net (see "Money semantics").

## Non-goals

- Multiple properties in the UI. The schema keys everything by `property_id` so a second property can be added later, but v1 shows one property per workspace.
- Property valuation, equity, mortgage principal versus interest, return on investment.
- Tenant management. The workbook also has sheets about tenant candidates; they are out of scope and must not be imported.
- Importing the workbook through the app. The history is loaded once (see "Loading the history").
- Fixing a duplicated month's import (two copies of the same rows in one month). It is a separate dedup issue to investigate after this work.

## Anti-goals

- Manual entries must never reach household numbers (Home, Budget, Transactions, averages). If they did, any manual entry for a month that also has bank rows would double count. Manual entries live only on the real estate page.
- No change to the household's monthly net, except one row fixed by hand during the history load (see "Loading the history"), which is a correction.
- Do not open cross-kind categorization to every category. Only categories marked "counts both ways" accept rows of the other direction, so a grocery purchase cannot be mis-clicked into Salary.

## Money semantics

### Signed categories ("counts both ways")

New column `categories.signed INTEGER NOT NULL DEFAULT 0`. Seeded `1` for `Rent`. Editable in category settings for any category (expense or income), with strings in both locales.

Rule: **for `expense` and `income` rows, the row's `kind` follows its category's kind.** When a row is put into a category of the other kind (only possible when that category is signed), the row's `kind` is set to the category's kind. `charged_amount` is never changed.

Why this is correct with the existing summaries:
- Income sums `charged_amount` (signed). A -500 row with `kind = 'income'` lowers income by 500.
- Expenses sum `-charged_amount`. The same row no longer counts as a 500 expense.
- Net = income - expenses is unchanged. Income and expenses both drop by 500, and the savings rate moves slightly.
- The symmetric case is already the card-refund semantics: a positive row with `kind = 'expense'` nets against its expense category.

Rows with `kind = 'transfer'` keep their kind on recategorize, as today.

Moving a flipped row back to a category of its original kind sets `kind` back, by the same rule.

Where the rule is applied:
- `applyUserCategory` in `src/server/lib/category-decisions.ts`. It is shared by the desktop route, the phone local write, and the PC change applier, so all three behave the same. The phone's local write path (`src/mobile/local-writes.ts`) must produce the same `kind` as the PC will.
- The merchant memory step in `categorizeWorkspaceTransactions`. Today it skips a memory hit whose `kind` differs from the row's kind. New behavior: if the remembered category is signed, apply it across kinds and flip the row's kind. Merchant memory only comes from user corrections and approvals, so a cross-kind hit is always the user's own choice.
- History majority vote and AI stay within one kind. They never flip a row.

Category pickers: when categorizing an `expense` row, the picker also lists signed `income` categories, and vice versa, under a small heading (for example "Counts as income"). This applies to every place the user picks a category for a transaction, on desktop and phone.

Signed sums audit: every income-side sum must use signed `charged_amount`, never `ABS`. Known spot: the auto budget query in `src/server/db/queries/budgets.ts` uses `ABS(charged_amount)` for non-expense rows. `Rent` is `tracking` and has no budget, but fix it to signed so a signed income category is never inflated.

### Real estate page totals

- Bank rows: `completed` transactions whose category is linked to the property, any of `expense` or `income`, signed `charged_amount` as is (money in positive, money out negative). Pending rows are excluded, like every summary.
- Manual entries: stored signed with the same convention.
- Per month: rent = sum of rows in `Rent` plus manual rent entries; mortgage = sum in `Mortgage` plus manual mortgage entries; expenses likewise; monthly balance = sum of everything in the month. Cumulative balance includes purchase costs.

## Categorization rules (description and amount)

The rent rows have generic bank descriptions (a mobile check deposit, a standing order). Merchant memory is keyed by description only, so teaching it "check deposit is Rent" would send every future check deposit into `Rent`. Rules solve this with an exact match the user creates on purpose.

- **What a rule is:** normalized description (same `normalizeMerchant` key as merchant memory) **and** exact `charged_amount` (signed, so +6,000 and -6,000 are different rules) map to a category. One rule per (workspace, description key, amount).
- **Creating one:** from any transaction row, desktop only, an action such as "Always categorize this description at this amount as...". The user picks the category (signed categories offered across kinds, as in the picker). The dialog shows how many other rows match and applies the rule to them too (on by default, can be unchecked).
- **Where it runs:** a new first step in `categorizeWorkspaceTransactions`, before merchant memory, for both kinds. A rule hit sets the category with `category_source = 'user'`, no `needs_review`, and flips `kind` when the category is signed and of the other kind.
- **No memory side effect:** applying a rule (at creation or on import) does not write merchant memory or a correction, so the generic description never learns the category. A normal manual recategorize keeps writing memory as today.
- **When the amount changes** (for example the rent goes up by 100), the new row no longer matches and falls through to memory, history and AI as usual. The user creates a new rule from that row. Old rules stay and do no harm.
- **Dates:** a rule has an optional `valid_from` and an optional `valid_until` (for example the lease end). It matches only rows whose transaction `date` falls inside the range. The create dialog asks for the end date (empty means no end).
- **Ending soon:** from 30 days before `valid_until`, Home's "Needs attention" shows "Rule ending: <description> at <amount> as <category> ends on <date>" with an **Extend** action (pick a new end date) and a **Let it end** action (dismiss). The item stays until extended or dismissed, including after the end date passes. The phone shows the item but not the actions (it cannot write rules).
- **Managing rules:** a short list in category settings (description, amount, category, dates, ending-soon badge) with extend and delete. Changing the amount is delete and recreate.

Schema (in the same migration):

```sql
CREATE TABLE categorization_rules (
  id INTEGER PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  merchant_key TEXT NOT NULL,     -- normalizeMerchant(description)
  amount REAL NOT NULL,           -- exact signed charged_amount
  category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  valid_from TEXT,                -- YYYY-MM-DD, inclusive; NULL = no start
  valid_until TEXT,               -- YYYY-MM-DD, inclusive; NULL = no end
  end_dismissed INTEGER NOT NULL DEFAULT 0,  -- user chose "let it end"
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (workspace_id, merchant_key, amount),
  CHECK (valid_until IS NULL OR valid_from IS NULL OR valid_until >= valid_from)
);
```

Amounts are compared rounded to agorot (2 decimals) to avoid float mismatch. The phone shows rule-assigned categories but cannot create rules.

## Data model

New migration `029_real_estate.sql` (and bump `APP_SCHEMA_VERSION`):

```sql
ALTER TABLE categories ADD COLUMN signed INTEGER NOT NULL DEFAULT 0;

CREATE TABLE properties (
  id INTEGER PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  purchase_date TEXT,            -- YYYY-MM-DD; the page starts at this month
  details TEXT,                  -- JSON array of {label, value}: utility account and meter numbers
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Categories whose bank rows belong to the property, with their role on the page.
CREATE TABLE property_categories (
  property_id INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('rent', 'mortgage', 'expense')),
  PRIMARY KEY (property_id, category_id)
);

-- Manual ledger: history from before Spent's data, and items not in any import.
CREATE TABLE property_entries (
  id INTEGER PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  property_id INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  date TEXT NOT NULL,            -- YYYY-MM-DD
  type TEXT NOT NULL CHECK (type IN ('purchase', 'mortgage', 'rent', 'expense')),
  amount REAL NOT NULL,          -- signed ILS: money in positive, money out negative
  description TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_property_entries_property_date ON property_entries(property_id, date);
```

Every query filters by `workspace_id` (join through `properties` for `property_categories`).

The migration seeds nothing. Most open-source users have no rental, and a universal `Mortgage` category would pull their home mortgage onto a property page. Instead, **creating a property** (from the page's empty state) creates its categories in that workspace, skipping a name that already exists and linking whatever it finds or creates:
- Expense parent `Real Estate` (`tracking`), leaves `Mortgage` and `Property Expenses` (`tracking`). AI descriptions say they are for the rental property, not the home the household lives in.
- Income `Rent` (`tracking`, `signed = 1`), description: rent received from tenants, net of rebates and refunds to tenants.
- Links: `Rent` as `rent`, `Mortgage` as `mortgage`, `Property Expenses` as `expense`.
- Hebrew names through the existing category-name messages (`Rent` is `שכר דירה`).

(The maintainer's household has one mortgage, the rental's, so the shared name is not ambiguous for them.)

The phone snapshot copies these tables as is (`VACUUM INTO`). Nothing in them is secret, so no stripping rules are needed.

## The page

`/real-estate`, in the main navigation after Trips. Desktop page plus a read-only `page.mobile.tsx`. GET handler in `src/server/api-handlers/` registered in both the desktop route and `src/mobile/router.ts`; write routes (property and entries CRUD) desktop only, so the phone returns "Not available on the phone".

Layout, top to bottom:

```
Real estate · <property name> · since <purchase month>
[Purchase costs] [Mortgage paid] [Net rent] [Property expenses] [Balance]
Monthly chart: rent and mortgage per month, cumulative balance line
Monthly table: Month | Mortgage | Rent | Expenses | Balance | Cumulative
               (each cell expands to its rows; bank rows link to the transaction)
Purchase costs: label | amount
Property details: label | value
Manual entries: add / edit / delete (desktop only)
```

- The month range runs from the purchase month to the current month. Months with no rows show zeros, so a missing rent month is visible.
- Each row in the expanded view shows whether it came from the bank or is a manual entry.
- Look and components follow the Trips and Home pages (tiles, Recharts, tables). English and Hebrew, RTL checked.

## Loading the history

Done once by the implementer against the live database, with a local script kept outside the repo (it reads the real workbook). Nothing from the workbook goes into tracked files.

From the workbook's balance sheet:
- Purchase costs (no dates in the workbook): `purchase` entries dated the property's purchase date.
- Monthly mortgage and rent: `mortgage` and `rent` entries for every month **before the first month the bank imports cover** (the cutover). From the cutover on, the bank rows are the source.
- Dated property expenses: `expense` entries, except those already present in an import (those get recategorized to `Property Expenses` instead).
- Property details: into `properties.details`.

Then categorize the existing bank rows:
- The departing-tenant refund was detected as a card payment (`kind = 'transfer'`) because the recipient's name contains a card company's name. Fix this one row by hand: set its `kind` to `expense`. No change to `CREDIT_CARD_PAYMENT_PATTERNS`.
- Mortgage debits to `Mortgage` through `applyUserCategory` (their description is specific, so merchant memory learning it is fine). Same for the property insurance card charge to `Property Expenses`.
- Rent check deposits and the monthly rebate standing order through **rules** (one rule per distinct description and amount), applied to all matching past rows, so merchant memory does not learn the generic descriptions. The rules for the current amounts end with the current lease (the user gives the date); rules for past amounts end at the month their amount changed.
- The departing-tenant refund to `Rent` by a plain recategorize (a one-off; its description is specific).

Cutover: every bank account the apartment uses (the one receiving the check and paying the mortgage, and the one paying the rebate) starts in the same month in Spent, so a single cutover month is exact. No per-account start date is needed.

The known duplicated month (see Non-goals) has both copies recategorized, so the page stays consistent with the transactions and corrects itself when the dedup fix removes the extra copy.

Check: for every month from the cutover, the page's rent equals the workbook's figure, except where the workbook spreads a one-off across two months (then the two-month total matches) and the duplicated month (shows double until the dedup fix).

Earlier manual recategorizations already taught merchant memory that the check-deposit description is `Investment Income`. Rules run first, so rent checks at a ruled amount go to `Rent`; any other check deposit keeps following that memory, as it does today.

## Approaches considered

1. **Signed categories plus a property page over linked categories (chosen).** Bank rows stay the source of truth, manual entries are page only, and household net is unchanged.
2. **Insert the history as synthetic transactions.** Rejected: Home would show months that hold only rent and mortgage, skewing averages and the cash-flow chart.
3. **Manual ledger only, entered every month.** Rejected: duplicates what the bank imports already bring in.

For negative rent, a separate "rent refunds" expense category was dropped at the user's request in favor of one signed `Rent` category. Making every category cross-kind was rejected as too easy to misuse.

For the generic rent descriptions, relying on merchant memory was rejected (it would route every check deposit to `Rent`). The user chose exact description-and-amount rules, created per transaction on purpose. A general fix to the card-payment patterns for the one misdetected row was also dropped at the user's request: it is a one-off, fixed by hand.

## Testing

Synthetic data only (`scripts/import-workbook-test-helpers.mjs`, `scripts/docs-seed/fake-data.mjs`).

- Kind-follows-category rule: recategorize into a signed category flips kind, back again restores, transfer rows untouched, phone local write matches the PC.
- Categorization: a cross-kind memory hit into a signed category is applied and flips kind; into an unsigned category it is still skipped.
- Summaries: a month with +6,000 and -500 in `Rent` shows income 5,500 in Rent, expenses not counting the 500, and net unchanged versus before the recategorize.
- Page math (pure module in `src/lib/real-estate/`): monthly series, cumulative balance, manual plus bank merge, pending excluded.
- Rules: a matching description and amount wins over merchant memory; a different amount falls through; a rule into a signed category flips kind; applying a rule writes no merchant memory; creating a rule applies to matching past rows only when asked; a row outside `valid_from`/`valid_until` does not match; the ending-soon item appears 30 days before the end, stays after it, and disappears on extend or dismiss.
- `npm run lint`, `npm run test:logic`, `npm run test:imports`, `npm run test:phone-sync`. Add the demo seed a property with fake entries so screenshots work.

## Left to the builder

- Exact component structure, chart styling, and table expand behavior, within the existing design language.
- Where the "counts both ways" switch sits in category settings.
- Where the "create rule" action sits on a transaction row, and the wording of the dialog.
- Endpoint shapes for property and entries CRUD.

After the work: rebuild and reinstall the APK (`npm run mobile:apk`). It touches migrations, i18n, shared components, `src/server/api-handlers/` and summary code.
