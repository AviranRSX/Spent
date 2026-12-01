"use client";

import { Fragment, useState } from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { ArrowUpRight, ChevronDown } from "lucide-react";
import { CardShell } from "@/components/home/card-shell";
import { cn } from "@/lib/utils";
import { formatSignedCurrency, formatWholeSpend } from "@/lib/formatters";
import { IS_MOBILE } from "@/lib/platform";
import type { LedgerMonth, LedgerRow } from "@/lib/real-estate/ledger";
import type { Locale } from "@/i18n/routing";
import {
  formatLedgerDay,
  formatLedgerMonth,
  formatSignedExact,
  transactionDayHref,
} from "./use-real-estate";

const RECENT_MONTHS = 12;
const NUM_CELL = "px-3 py-2.5 text-end tabular-nums";
// Below md only Month, Balance and Cumulative fit; the expanded month lists the rest.
const WIDE_ONLY = "hidden md:table-cell";

function signedTone(amount: number): string {
  if (Math.round(amount) === 0) return "text-muted-foreground";
  return amount > 0 ? "text-[var(--status-on-track)]" : "text-[var(--status-over)]";
}

export function PropertyMonthTable({
  months,
  currentMonth,
}: {
  months: LedgerMonth[];
  currentMonth: string;
}) {
  const t = useTranslations("realEstate");
  const locale = useLocale() as Locale;
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [showAll, setShowAll] = useState(false);

  // Newest first. A past month with no rent after rent has started is flagged,
  // so a missing payment stands out; the current month may not have it yet.
  const firstRentMonth = months.find((m) => m.rows.some((row) => row.role === "rent"))?.month;
  const ordered = [...months].reverse();
  const visible = showAll ? ordered : ordered.slice(0, RECENT_MONTHS);

  const toggle = (month: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(month)) next.delete(month);
      else next.add(month);
      return next;
    });

  return (
    <CardShell label={t("table.title")}>
      <div className="-mx-5 overflow-x-auto md:-mx-6">
        <table className="w-full text-sm md:min-w-[40rem]">
          <thead>
            <tr className="border-b border-border text-xs text-muted-foreground">
              <th className="py-2 ps-5 pe-3 text-start font-medium md:ps-6">{t("table.month")}</th>
              <th className={cn(WIDE_ONLY, "px-3 py-2 text-end font-medium")}>{t("table.mortgage")}</th>
              <th className={cn(WIDE_ONLY, "px-3 py-2 text-end font-medium")}>{t("table.rent")}</th>
              <th className={cn(WIDE_ONLY, "px-3 py-2 text-end font-medium")}>{t("table.expenses")}</th>
              <th className="px-3 py-2 text-end font-medium">{t("table.balance")}</th>
              <th className="py-2 ps-3 pe-5 text-end font-medium md:pe-6">{t("table.cumulative")}</th>
            </tr>
          </thead>
          <tbody>
            {visible.map((m) => {
              const isOpen = expanded.has(m.month);
              const hasRows = m.rows.length > 0;
              const missingRent =
                firstRentMonth != null &&
                m.month > firstRentMonth &&
                m.month < currentMonth &&
                !m.rows.some((row) => row.role === "rent");
              const label = formatLedgerMonth(m.month, locale);
              return (
                <Fragment key={m.month}>
                  <tr
                    className={cn(
                      "border-b border-border/60 transition-colors",
                      hasRows && "cursor-pointer hover:bg-accent/40",
                      isOpen && "bg-accent/30"
                    )}
                    onClick={hasRows ? () => toggle(m.month) : undefined}
                  >
                    <td className="py-2.5 ps-5 pe-3 md:ps-6">
                      {hasRows ? (
                        <button
                          type="button"
                          onClick={(event) => {
                            event.stopPropagation();
                            toggle(m.month);
                          }}
                          aria-expanded={isOpen}
                          aria-label={t("table.showEntries", { month: label })}
                          className={cn(
                            "inline-flex items-center gap-1.5 font-medium underline-offset-4 hover:underline",
                            IS_MOBILE && "min-h-11"
                          )}
                        >
                          <ChevronDown
                            className={cn(
                              "size-3.5 text-muted-foreground transition-transform",
                              !isOpen && "ltr:-rotate-90 rtl:rotate-90"
                            )}
                            aria-hidden="true"
                          />
                          {label}
                        </button>
                      ) : (
                        <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                          <span className="inline-block size-3.5" aria-hidden="true" />
                          {label}
                        </span>
                      )}
                      {m.month === currentMonth ? (
                        <span className="ms-1.5 text-xs text-muted-foreground">{t("soFar")}</span>
                      ) : null}
                    </td>
                    <AmountCell value={-m.mortgage} locale={locale} />
                    <td
                      className={cn(WIDE_ONLY, NUM_CELL, missingRent && "text-[var(--status-heads-up)]")}
                      title={missingRent ? t("table.missingRent") : undefined}
                    >
                      <span dir="ltr" className={cn(!missingRent && Math.round(m.rent) === 0 && "text-muted-foreground")}>
                        {formatWholeSpend(m.rent, locale)}
                      </span>
                      {missingRent ? <span className="sr-only"> {t("table.missingRent")}</span> : null}
                    </td>
                    <AmountCell value={-m.expense} locale={locale} />
                    <td className={cn(NUM_CELL, "font-medium", signedTone(m.balance))}>
                      <span dir="ltr">{formatSignedCurrency(m.balance, locale)}</span>
                    </td>
                    <td className={cn(NUM_CELL, "ps-3 pe-5 md:pe-6")}>
                      <span dir="ltr">{formatSignedCurrency(m.cumulative, locale)}</span>
                    </td>
                  </tr>
                  {isOpen ? (
                    <tr className="border-b border-border/60 bg-muted/30">
                      <td colSpan={6} className="px-5 py-2 md:px-6">
                        <MonthSummary month={m} missingRent={missingRent} />
                        <MonthRows rows={m.rows} />
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
      {ordered.length > RECENT_MONTHS ? (
        <div className="mt-3">
          <button
            type="button"
            onClick={() => setShowAll((v) => !v)}
            className={cn(
              "text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline",
              IS_MOBILE && "min-h-11"
            )}
          >
            {showAll ? t("table.showRecent") : t("table.showAll", { count: ordered.length })}
          </button>
        </div>
      ) : null}
    </CardShell>
  );
}

function AmountCell({ value, locale }: { value: number; locale: Locale }) {
  return (
    <td className={cn(WIDE_ONLY, NUM_CELL, Math.round(value) === 0 && "text-muted-foreground")}>
      <span dir="ltr">{formatWholeSpend(value, locale)}</span>
    </td>
  );
}

/** Phone width only: the columns the table hides, at the top of the open month. */
function MonthSummary({ month, missingRent }: { month: LedgerMonth; missingRent: boolean }) {
  const t = useTranslations("realEstate.table");
  const locale = useLocale() as Locale;
  const items = [
    { key: "mortgage", label: t("mortgage"), value: -month.mortgage, flag: false },
    { key: "rent", label: t("rent"), value: month.rent, flag: missingRent },
    { key: "expenses", label: t("expenses"), value: -month.expense, flag: false },
  ];
  return (
    <dl className="grid grid-cols-3 gap-2 border-b border-border/50 pt-1 pb-2.5 md:hidden">
      {items.map((item) => (
        <div key={item.key} className="min-w-0">
          <dt className="text-[11px] text-muted-foreground">{item.label}</dt>
          <dd
            className={cn(
              "text-sm font-medium tabular-nums",
              item.flag && "text-[var(--status-heads-up)]",
              !item.flag && Math.round(item.value) === 0 && "text-muted-foreground"
            )}
          >
            <span dir="ltr">{formatWholeSpend(item.value, locale)}</span>
            {item.flag ? <span className="sr-only"> {t("missingRent")}</span> : null}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function MonthRows({ rows }: { rows: LedgerRow[] }) {
  const t = useTranslations("realEstate");
  const locale = useLocale() as Locale;
  const sorted = [...rows].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return (
    <ul className="divide-y divide-border/50">
      {sorted.map((row) => (
        <li key={`${row.source}-${row.id}`} className="flex items-center gap-3 py-2">
          <span className="hidden w-24 shrink-0 text-xs tabular-nums text-muted-foreground md:block">
            {formatLedgerDay(row.date)}
          </span>
          <div className="min-w-0 flex-1">
            <div
              dir="auto"
              className={cn(
                "w-fit max-w-full truncate text-sm",
                !row.description && "text-muted-foreground"
              )}
            >
              {row.description ?? t("table.noDescription")}
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              <span className="tabular-nums md:hidden">{formatLedgerDay(row.date)}</span>
              <span>{t(`roles.${row.role}`)}</span>
              <SourceBadge source={row.source} />
            </div>
          </div>
          <span className="shrink-0 text-sm font-medium tabular-nums">
            <span dir="ltr">{formatSignedExact(row.amount, locale)}</span>
          </span>
          {row.source === "bank" ? (
            <Link
              href={transactionDayHref(row.date)}
              className="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              aria-label={t("table.openTransaction")}
              title={t("table.openTransaction")}
            >
              <ArrowUpRight className="size-4 rtl:-scale-x-100" aria-hidden="true" />
            </Link>
          ) : (
            <span className="size-8 shrink-0" aria-hidden="true" />
          )}
        </li>
      ))}
    </ul>
  );
}

export function SourceBadge({ source }: { source: LedgerRow["source"] }) {
  const t = useTranslations("realEstate.source");
  return (
    <span
      className={cn(
        "rounded-full px-1.5 py-0.5 text-[10px] font-medium",
        source === "bank"
          ? "bg-[color-mix(in_oklch,var(--chart-income)_16%,transparent)] text-foreground/80"
          : "bg-muted text-muted-foreground"
      )}
    >
      {t(source)}
    </span>
  );
}
