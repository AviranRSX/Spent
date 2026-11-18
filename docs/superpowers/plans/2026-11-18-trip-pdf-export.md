# Trip PDF Export Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An "Export PDF" button on each trip that opens a print-ready, shareable trip cost report, plus the shared report mechanism the Home and Transactions reports will reuse, and the app version bump to 1.2.0.

**Architecture:** A desktop-only route `/report/trip/[id]` renders outside `AppShell`. It fetches `getTripDetail(id)` (the same server totals as the trip tab) and lays the report out on a white A4 sheet. A screen-only toolbar holds the options and a **Save as PDF** button that calls `window.print()`. Print CSS hides the toolbar and forces light colors. Pure helpers (redaction, document title) live in `src/lib/reports/` and are covered by `node --test`.

**Tech Stack:** Next.js 16 App Router, React 19, TanStack Query, next-intl, Recharts, Tailwind v4.

**Spec:** `docs/superpowers/specs/2026-11-18-pdf-export-design.md` (sections "Shared mechanism", "Privacy", "Trip report", "Release").

## Global Constraints

- PC only. Report routes have no `*.mobile.tsx` file, and `ExportPdfButton` renders `null` when `IS_MOBILE` is true.
- Never re-sum money on the client. Totals, breakdown and daily points come from `TripDetail` exactly as served.
- Privacy: render only allowlisted member fields (`date`, `description`, `categoryName`, `categoryColor`, `chargedAmount`, `originalAmount`, `originalCurrency`, `status`, `phase`). No account labels, card digits, IDs, file names, workspace name or people's names. Descriptions pass through `redactSensitiveDigits`.
- Every user-facing string goes in both `src/i18n/messages/en.json` and `he.json`.
- No em dashes anywhere, including copy and comments.
- Charts in the report render with `isAnimationActive={false}`.
- Before writing route code, read `node_modules/next/dist/docs/01-app` on dynamic route segments (`params` is a Promise in this Next version).
- Never commit anything from `/transactions/` or `/data/`. Verify with the Demo workspace (`npm run seed:demo`) only.

## Review Focus

1. **A description that contains a card or account number** (for example `PAYMENT CARD 4580-1234-5678-9012` or `כרטיס 1234`): it must print masked. Tests in Task 2.
2. **A Hebrew trip name with characters that are illegal in file names** (`/`, `:`, `?`): the suggested PDF name must still be valid and keep the Hebrew. Tests in Task 2.
3. **The app in dark theme**: the report must still render dark text on white, on screen and in print. Manual check in Task 5.
4. **A trip with no members, or an id that no longer exists**: the report shows the existing "no members" text, or a load error with a link back to Trips, and never crashes. Manual check in Task 5.
5. **A long transaction list spanning pages**: rows never split across pages and the table header repeats. Manual check in Task 5.

---

### Task 1: Bump the app version to 1.2.0

**Files:**
- Modify: `package.json:3`
- Modify: `package-lock.json:3` and `package-lock.json:9` (root `""` package entry only)

- [ ] **Step 1:** Set `"version": "1.2.0"` in the three places above. Do not touch `android/app/build.gradle`.
- [ ] **Step 2:** Run `npm pkg get version`. Expected: `"1.2.0"`. Run `git diff --stat`. Expected: only the two files.
- [ ] **Step 3: Commit** `chore: bump version to 1.2.0`.

### Task 2: Pure report helpers

**Files:**
- Create: `src/lib/reports/redact.ts`
- Create: `src/lib/reports/title.ts`
- Create: `scripts/test-reports.mjs`
- Modify: `.gitignore` (add `!scripts/test-reports.mjs` under "Local test scripts")
- Modify: `package.json` (append `scripts/test-reports.mjs` to the `test:logic` file list)

**Interfaces:**
- Produces: `redactSensitiveDigits(text: string): string`
- Produces: `buildReportDocumentTitle(parts: ReadonlyArray<string | null | undefined>): string`

- [ ] **Step 1: Write the failing tests** in `scripts/test-reports.mjs`. Import with `await import("../src/lib/reports/redact.ts")` the way `scripts/test-setup-import-and-budget-suggestions.mjs` does. Use only invented strings.

```js
test("redaction masks long digit runs with separators", () => {
  assert.equal(redactSensitiveDigits("PAYMENT 4580-1234-5678-9012"), "PAYMENT ••••-••••-••••-••••");
  assert.equal(redactSensitiveDigits("ACC 12 345 678901"), "ACC •• ••• ••••••");
});
test("redaction masks a 4 digit token after card wording", () => {
  assert.equal(redactSensitiveDigits("כרטיס 1234 חיוב"), "כרטיס •••• חיוב");
  assert.equal(redactSensitiveDigits("Card ending 9876"), "Card ending ••••");
});
test("redaction keeps short numbers, years and plain merchant names", () => {
  for (const s of ["CAFE 24", "HOTEL 2026", "סופר 7", "TERMINAL 3 PARKING", "שופרסל דיל", "תשלום 12.05.2026", "BOOKING 03/05/2026"]) {
    assert.equal(redactSensitiveDigits(s), s);
  }
});
test("document title joins parts, drops empties and strips file-name characters", () => {
  assert.equal(buildReportDocumentTitle(["Spent", "טיול: יוון/כרתים?", null, "3–9 May 2026"]), "Spent - טיול יוון כרתים - 3–9 May 2026");
  assert.equal(buildReportDocumentTitle(["Spent", "  ", undefined, "Trip"]), "Spent - Trip");
});
```

- [ ] **Step 2:** Run `node --conditions react-server --experimental-transform-types --test scripts/test-reports.mjs`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement `redactSensitiveDigits`.** Rules: (a) a run of digits joined by single `-` or space separators (not `.` or `/`, so dates like `12.05.2026` survive) with **8 or more digits in total** gets each digit replaced by `•`, keeping the separators; (b) a standalone 4 to 7 digit token directly after card wording (case-insensitive `card`, `ending`, `כרטיס`, `כ.א`, `מסתיים ב`, optionally followed by `no.`, `#` or `:`) is masked the same way. Nothing else changes.
- [ ] **Step 4: Implement `buildReportDocumentTitle`.** Trim each part. Drop empty, null and undefined parts. Replace each run of `\ / : * ? " < > |` with a single space and collapse repeated spaces. Join with `" - "` (hyphen, not a dash character).
- [ ] **Step 5:** Run the tests. Expected: PASS. Run `npm run test:logic`. Expected: all pass, with the new file included.
- [ ] **Step 6: Commit** `feat: add report redaction and title helpers`.

### Task 3: Shared report shell and Export button

**Files:**
- Create: `src/components/reports/report-shell.tsx`
- Create: `src/components/reports/export-pdf-button.tsx`
- Modify: `src/app/globals.css` (append the print block)
- Modify: `src/i18n/messages/en.json`, `src/i18n/messages/he.json` (new top-level `reports` namespace)

**Interfaces:**
- Consumes: `buildReportDocumentTitle` (Task 2).
- Produces: `ReportShell({ title, subtitle, documentTitleParts, options, children }: { title: string; subtitle?: string; documentTitleParts: ReadonlyArray<string | null | undefined>; options?: ReactNode; children: ReactNode })`
- Produces: `ReportSection({ title, children }: { title: string; children: ReactNode })`, a card with `break-inside: avoid`.
- Produces: `ExportPdfButton({ href }: { href: string })`

- [ ] **Step 1: Strings.** Add `reports` to both locale files with these keys:

| key | en | he |
| --- | --- | --- |
| `exportPdf` | Export PDF | ייצוא ל-PDF |
| `savePdf` | Save as PDF | שמירה כ-PDF |
| `printHint` | In the print dialog choose "Save as PDF" and turn off headers and footers. | בחלון ההדפסה בחרו "שמירה כ-PDF" וכבו כותרות עליונות ותחתונות. |
| `generatedOn` | Generated with Spent on {date} | נוצר ב-Spent בתאריך {date} |
| `loading` | Preparing the report… | מכין את הדוח… |
| `loadError` | This report could not be loaded. | לא ניתן לטעון את הדוח. |
| `backToApp` | Back to Spent | חזרה ל-Spent |
| `includeTransactions` | Include transactions | לכלול עסקאות |
| `tripTitle` | Trip cost report | דוח עלויות טיול |

- [ ] **Step 2: `ReportShell`.** It has a screen-only toolbar (`print:hidden`) with the title, an `options` slot, the `printHint` text and a primary `Save as PDF` button (`onClick={() => window.print()}`, `Printer` icon from lucide). Below the toolbar is a sheet `div.report-sheet` (`mx-auto max-w-[210mm] bg-white p-[14mm] shadow` on screen, no shadow or padding in print) holding the header (title, subtitle), the `children`, and a footer with `generatedOn`. The footer date uses `Intl.DateTimeFormat` for the current locale with `dateStyle: "medium"`. A `useEffect` sets `document.title = buildReportDocumentTitle(documentTitleParts)`.
- [ ] **Step 3: Print and light-palette CSS** in `globals.css`. `.report-sheet` redeclares the light tokens (copy the `:root` values for `--background`, `--foreground`, `--card`, `--card-foreground`, `--muted`, `--muted-foreground`, `--border`, `--primary`) and sets `color-scheme: light; background: #fff; color: var(--foreground)`, so it stays light under `.dark`. Under `@media print`: `@page { size: A4; margin: 14mm; }`, `html, body { background: #fff !important; }`, `.report-sheet { box-shadow: none; padding: 0; max-width: none; }`, `.report-avoid-break, .report-sheet tr { break-inside: avoid; }`, `.report-sheet thead { display: table-header-group; }`, and `print-color-adjust: exact` on `.report-sheet`.
- [ ] **Step 4: `ExportPdfButton`.** Return `null` when `IS_MOBILE`. Otherwise an outline `size="sm"` Button with the `FileDown` icon and `t("reports.exportPdf")`, `onClick={() => window.open(href, "_blank", "noopener")}`.
- [ ] **Step 5:** Run `npm run lint` and `npx tsc --noEmit -p .`. Expected: no errors. Check both locale files parse: `node -e "require('./src/i18n/messages/he.json')"`.
- [ ] **Step 6: Commit** `feat: add a shared print-ready report shell and Export PDF button`.

### Task 4: Trip report page and button

**Files:**
- Create: `src/app/report/trip/[id]/page.tsx`
- Create: `src/components/reports/trip-report.tsx`
- Modify: `src/components/trips/trip-daily-chart.tsx` (add an optional `animate?: boolean` prop, default `true`, passed to the Bar's `isAnimationActive`)
- Modify: `src/components/trips/trip-detail.tsx` (add the Export button to `TripHeader` `actions`)

**Interfaces:**
- Consumes: `ReportShell`, `ReportSection`, `ExportPdfButton` (Task 3); `redactSensitiveDigits`, `buildReportDocumentTitle` (Task 2); `getTripDetail(id: number): Promise<TripDetail>` from `src/lib/api.ts`; `formatTripDates`, `formatTripAmount`, `formatOriginalAmount`, `formatTripDay` from `src/lib/trips/format.ts`; `translateCategoryName` from `src/lib/i18n-data`; `TRANSFERS_CATEGORY_NAME` from `src/lib/trips/summary`.
- Produces: `TripReport({ tripId }: { tripId: number })` and the route `/report/trip/<id>?transactions=1`.

- [ ] **Step 1: Route.** `page.tsx` is a server component with `export const dynamic = "force-dynamic"`. It calls `redirect("/setup")` when `!canOpenAnyWorkspace()` (as in `src/app/trips/page.tsx`), awaits `params`, and calls `notFound()` for a non-positive-integer id. It renders `<Suspense fallback={null}><TripReport tripId={id} /></Suspense>`, with no `AppShell`.
- [ ] **Step 2: `TripReport`.** It runs `useQuery({ queryKey: ["trips", "detail", tripId], queryFn: () => getTripDetail(tripId) })`; reuse the key shape from `TRIP_KEYS` in `use-trip-actions.ts` if it exists there. While loading it shows `reports.loading`. On error it shows `reports.loadError` and a link to `/trips` with `reports.backToApp`. The `transactions` search param (`"1"` means on) drives a Checkbox in the shell's `options`, which updates the URL with `router.replace`.
  Content, in order, inside `ReportShell` (`title` is the trip name; `subtitle` is country, `formatTripDates`, `trips.days` count, and currency; `documentTitleParts` is `["Spent", trip.name, formatTripDates(...)]`):
  1. KPI grid (4 columns): `trips.detail.kpiTotal`, `kpiPerDay`, `kpiBefore`, `kpiDuring`, via `formatTripAmount`. Then the `pendingNote` and `notCountedTransfers` lines when they apply, with the same conditions as `trip-detail.tsx`.
  2. `ReportSection` `trips.detail.breakdownTitle`: reuse `<TripCategoryBreakdown slices={detail.breakdown} />` and add a purchase count per row. A count column in a report-only table is acceptable if the component should not change.
  3. `ReportSection` `trips.detail.chartTitle`: `<TripDailyChart points={detail.daily} animate={false} />`.
  4. Only when the option is on, `ReportSection` `trips.detail.transactionsTitle`: a `<table>` grouped by phase (`beforeGroup`, `duringGroup`) with columns date (`formatTripDay`), description (`redactSensitiveDigits`, `dir="auto"`), category (translated, or `detail.uncategorized`), amount (`formatTripAmount(-chargedAmount)` in a `dir="ltr"` span, plus `formatOriginalAmount(originalAmount, originalCurrency)` beneath it when the currency is not ILS). Pending and Transfers rows carry the `detail.pending` or `detail.notCounted` pill. Read only the allowlisted fields from Global Constraints.
- [ ] **Step 3: Button.** In `trip-detail.tsx`, pass `<ExportPdfButton href={`/report/trip/${tripId}`} />` into `TripHeader`'s `actions`, alongside any existing actions.
- [ ] **Step 4:** Run `npm run lint`, `npx tsc --noEmit -p .` and `npm run test:logic`. Expected: clean and all pass.
- [ ] **Step 5: Commit** `feat: export a trip as a print-ready PDF report`.

### Task 5: Verify in the browser

- [ ] **Step 1:** Run `npm run seed:demo` with `SPENT_DATA_DIR` pointed at a temp folder such as `.tmp-tests/demo`, so the live database is untouched. Start `npm run dev` with the same `SPENT_DATA_DIR` and open Trips in the Demo workspace.
- [ ] **Step 2:** For one trip, in English: click Export PDF, compare the four KPIs and the breakdown amounts with the trip tab (they must match exactly), turn on Include transactions, and print to PDF. Check the light sheet, the chart drawn in full, no toolbar in the PDF, rows not split, and the header repeated on page 2.
- [ ] **Step 3:** Repeat in Hebrew (set the `NEXT_LOCALE=he` cookie through Settings → General): RTL layout, Hebrew descriptions, amounts read left to right.
- [ ] **Step 4:** Switch the app to dark theme and reopen the report. It must still be light.
- [ ] **Step 5:** Open `/report/trip/999999`. Expected: the load error with a link back. Open a trip with no members. Expected: the "no members" text and zero KPIs.
- [ ] **Step 6:** Run `npm run mobile:build`. Expected: it succeeds and no `report` page appears under `out-mobile/`.
- [ ] **Step 7:** Tell the user the APK needs rebuilding (`npm run mobile:apk`) because shared trip components and i18n messages changed, and that the always-on service needs `npm run service:reload`.
