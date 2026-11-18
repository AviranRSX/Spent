# PDF export: design

## Intent

Let the user export what they see on Trips, Home and Transactions to a PDF they can share with other people. The main case today is trips: share a trip's cost with friends so that, if they plan something similar, they know what to expect. The PDFs are about totals and the split by category, and they must render Hebrew (merchant names, category names, the Hebrew UI) correctly.

## Goals

- An Export button on three PC screens, each producing a clean, A4 print-ready report:
  1. **Trip** (built first): one report per trip.
  2. **Home**: the general info and statistics for the selected month.
  3. **Transactions**: one month.
- Numbers in the PDF match the screen exactly.
- Correct Hebrew and RTL in both locales, in text and in charts.

## Non-goals

- The phone app. Export is PC only.
- Per-person cost splitting or "who owes whom" for trips.
- CSV, Excel or OFX exports (still out of scope per `AGENTS.md`).
- One-click `.pdf` download without the print dialog (possible later, see Approaches).
- Exporting Budget, Credit Card or Settings.

## Anti-goals

- A PDF whose totals differ from the screen. The report must never re-sum money on the client; it reads the same server-computed totals the screen uses.
- A report that leaks more than the user meant to share. A trip cost guide for friends must not show card last-4 digits, account numbers or bank names by default.
- A report that looks rough (clipped tables, charts cut across pages, dark-mode colors on paper).

## Constraints

- Hebrew/RTL text must be correct, which rules out PDF libraries without bidi support.
- Desktop pages only. The mobile build compiles only `*.mobile.tsx`, so new report routes without a `.mobile.tsx` file are excluded from the APK automatically. The Export buttons must be hidden when `IS_MOBILE` is true (the trips, home and transactions components are shared with the phone).
- Every user-facing string goes in both `src/i18n/messages/en.json` and `he.json`.
- Every query stays workspace-scoped (the existing API routes already are).
- No em dashes.

## Approaches

- **A. Print-ready report page plus the browser's "Save as PDF" (chosen).** The Export button opens a dedicated report page in a new tab, laid out for A4. The user saves it through the browser print dialog. The browser renders Hebrew, RTL and the Recharts SVG charts exactly as in the app, with no new dependencies. Cost: one extra click in the print dialog, and the browser's own print headers and footers are the user's to turn off.
- **B. Server-side PDF through Puppeteer.** The same report page, rendered by headless Chrome in an API route and returned as a `.pdf` download. It gives one-click output but depends on Puppeteer, which is only present through the opt-in scraper package, and adds seconds and failure modes. It stays a later option, since it can render the same report pages unchanged.
- **C. Client PDF library (jsPDF, react-pdf).** It needs embedded Hebrew fonts and manual bidi handling, and the charts redrawn. This is the most work for the weakest Hebrew result, so it was rejected.

The user picked A.

## Decided by the user

- PC only.
- Approach A.
- Trips first. One export per trip.
- A trip report is a **cost guide** (option 1): what the trip cost, not a split per person.
- Hebrew transaction names must render correctly.
- The Transactions report follows the on-screen filters (kind, source, accounts, period).
- No sensitive data in any report: no card or bank account numbers (see Privacy).
- App version becomes 1.2.0.

## Design

### Shared mechanism

- New desktop-only routes under `src/app/report/` that render **without** `AppShell` (no sidebar or header):
  - `/report/trip/[id]`
  - `/report/home?month=YYYY-MM`
  - `/report/transactions?month=YYYY-MM`
  These follow the same `canOpenAnyWorkspace()` redirect as the existing pages.
- Each report page is a client component that fetches through the existing `src/lib/api.ts` functions (`getTripDetail`, `getHome`, `getTransactionsSummary`, `getTransactions`), so the numbers come from the same server code as the screen.
- **Screen toolbar** (hidden in print): the report title, any report options (for example "Include transactions"), and a primary **Save as PDF** button that calls `window.print()`. The page does not auto-print, so the user can set options first. It shows the report as a white A4-width sheet.
- **Print CSS**: `@page { size: A4; margin: 14mm }`. The light palette is forced in the report regardless of the app theme. `break-inside: avoid` applies to cards, charts and table rows, and table headers repeat on each page (`thead { display: table-header-group }`).
- **Charts** render with animation off (`isAnimationActive={false}`) and fixed pixel widths, so they print fully drawn and sized.
- **Locale**: the report uses the current `NEXT_LOCALE`, `dir="rtl"` in Hebrew. Descriptions and merchant names get `dir="auto"`. Amounts stay `dir="ltr"` as they do on screen.
- **Document title** (the browser's suggested PDF file name): for example `Spent - <trip name> - <dates>`, `Spent - Home - 2026-10`, `Spent - Transactions - 2026-10`.
- **Footer** on every report: "Generated with Spent on <date>". No workspace name, account numbers or card digits.
- An `ExportButton` component (icon plus "Export PDF") opens the report URL with `window.open(url, "_blank")`. It renders nothing when `IS_MOBILE`.

### Privacy (user requirement)

Every report is meant to be shared, so no report ever shows:

- credit card numbers or last-4 digits, bank account numbers, branch numbers;
- the user-set account or card labels (`accountLabel`), which are free text and may contain digits or names;
- reference or transaction IDs, import file names, workspace name, household member names.

Rule for the builder: the report components render only an allowlisted set of fields (date, description, category, provider name, amounts, currency, status, kind). They never spread a full transaction object into the UI. As a second guard, any free-text field shown (description) passes through a `redactSensitiveDigits` helper that masks runs of 4 or more digits that look like a card or account number (for example `1234-5678` or a lone `4 digits` token preceded by card wording). It keeps amounts and dates, which are rendered from numeric fields, not from text. The helper is pure and covered by `node --test` with synthetic strings.

### Trip report (first)

The button goes in the trip tab, next to the existing trip header actions. Contents:

1. Header: trip name, country, date range, number of days.
2. KPI row: total, per day, before the trip, during the trip (from `TripDetail`). A note when pending members exist, matching the screen's wording.
3. Category split: a table (category with its color dot, parent group, amount, share %, count of purchases) plus a horizontal bar or donut matching the screen's `TripCategoryBreakdown`.
4. Daily spend chart (`TripDailyChart` data).
5. Optional, **off by default**: the transaction list (date, description, category, amount in charged currency, and original amount and currency when they differ). Transfers and pending rows are shown and marked as not counted, mirroring the screen rules.

### Home report (second)

For the selected month (the button passes the Home `month`):

1. KPI tiles: income, expenses, net, savings rate, with deltas and 6-month averages.
2. 12-month cash-flow chart.
3. Where money went: category groups and leaves with amounts and shares.
4. Budget pace table (budget, spent, remaining, pace), when budgets exist.
5. Averages (spending stats) for the default range.

Left out on purpose, because they are internal to-dos and not something to share: needs attention, recent transactions, bank health and sync status.

### Transactions report (third)

For the period and filters currently on the Transactions page (user decision: "export what I see"):

- The Export button passes the page's month (or custom date range), **kind** (expense, income, all), **source type** (all, bank, card) and **selected accounts** in the report URL. The report applies exactly these, so its totals equal the screen's.
- Search text and review-status filters (needs review, uncategorized, low confidence) are **not** carried over: a shared monthly report should not depend on a search term or a review queue.
- The report header lists the applied filters in words (for example "Expenses · Card only · 2 accounts"), never as account numbers or labels.
- When kind is "all", rows with `kind = 'transfer'` (card-bill payments, transfers) are listed but marked "not counted", matching the summary math.

1. Summary from `getTransactionsSummary` with the same period and source filters: income, expenses, net, and spending by category.
2. The full list of the month's transactions, fetched page by page until all rows are loaded (never truncated). Columns: date, description, category, source (provider name only), amount, and status when pending. The list is sorted by date.

## Builder's calls (my proposals, open to correction)

- The trip report hides the transaction list by default, because the goal is a cost guide and friends do not need every purchase.
- No card or account identifiers in any report. The Transactions report has a Source column that shows only the provider name (Max, Isracard, Hapoalim and so on), never the user-set `accountLabel`, because that free-text label can hold card digits or a household member's name.
- Reports never auto-print. Clicking Save as PDF is the one deliberate step.

## Release

- Bump the app version to **1.2.0** in `package.json` and `package-lock.json` (the root entries only). The Android `versionName` in `android/app/build.gradle` is separate and stays as is unless the user asks.

## Left to the builder

- Exact visual layout within the existing design language (fonts, card radius, colors from `globals.css`).
- Whether the report charts reuse the existing chart components with a `print` prop or have small print-specific versions.
- How the paging loop for the full transaction list is written.

## Verification

- `npm run lint`, `npm run test:logic`.
- Pure helpers (report title and file name, transaction paging) get `node --test` coverage with synthetic data.
- Manual check against the seeded Demo workspace (`npm run seed:demo`), in English and Hebrew: open each report, check that its totals match the screen, print to PDF, and check the page breaks, RTL and the charts.
- Touches shared components and i18n messages, so the APK needs rebuilding per the APK rebuild rule, even though the buttons are hidden on the phone.
