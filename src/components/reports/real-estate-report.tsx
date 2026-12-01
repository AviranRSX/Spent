"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { Checkbox } from "@/components/ui/checkbox";
import { PropertyChartPrint } from "@/components/real-estate/property-chart";
import { usePropertyTiles } from "@/components/real-estate/property-tiles";
import {
  formatLedgerDay,
  formatLedgerMonth,
  formatSignedExact,
  REAL_ESTATE_KEY,
} from "@/components/real-estate/use-real-estate";
import { getRealEstate } from "@/lib/api";
import { formatSignedCurrency, formatWholeSpend } from "@/lib/formatters";
import { redactSensitiveDigits } from "@/lib/reports/redact";
import { joinReportParts } from "@/lib/reports/title";
import type { LedgerMonth, LedgerRow, PropertyLedger } from "@/lib/real-estate/ledger";
import type { Property } from "@/lib/real-estate/types";
import { cn } from "@/lib/utils";
import type { Locale } from "@/i18n/routing";
import { ReportMessage, ReportSection, ReportShell } from "./report-shell";

const TH = "py-1.5 text-[10px] font-semibold uppercase tracking-[0.08em] text-muted-foreground";
const TD = "py-1.5 align-top";
const NUM = "px-2 text-end tabular-nums";

function byDate(a: LedgerRow, b: LedgerRow): number {
  return a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id;
}

export function RealEstateReport() {
  const tReports = useTranslations("reports");
  const query = useQuery({ queryKey: REAL_ESTATE_KEY, queryFn: getRealEstate });

  if (query.isLoading) {
    return <ReportMessage>{tReports("loading")}</ReportMessage>;
  }
  if (!query.data?.property || !query.data.ledger) {
    return (
      <ReportMessage>
        <p>{tReports("loadError")}</p>
        <Link href="/real-estate" className="text-foreground underline underline-offset-4">
          {tReports("backToApp")}
        </Link>
      </ReportMessage>
    );
  }
  return <PropertyReport property={query.data.property} ledger={query.data.ledger} />;
}

function PropertyReport({ property, ledger }: { property: Property; ledger: PropertyLedger }) {
  const t = useTranslations("realEstate");
  const tReports = useTranslations("reports");
  const locale = useLocale() as Locale;
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const includeEntries = searchParams.get("entries") === "1";
  const tiles = usePropertyTiles(ledger);

  const sinceMonth = property.purchaseDate?.slice(0, 7) ?? ledger.months[0]?.month ?? null;
  const monthCount = sinceMonth ? ledger.months.filter((m) => m.month >= sinceMonth).length : 0;
  const subtitle = joinReportParts([
    tReports("realEstateTitle"),
    sinceMonth ? t("since", { month: formatLedgerMonth(sinceMonth, locale) }) : null,
    sinceMonth ? t("monthsHeld", { count: monthCount }) : null,
  ]);
  const hasData = ledger.months.some((m) => m.rows.length > 0);

  const setIncludeEntries = (on: boolean) => {
    const params = new URLSearchParams(searchParams.toString());
    if (on) params.set("entries", "1");
    else params.delete("entries");
    const qs = params.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  };

  return (
    <ReportShell
      title={property.name}
      subtitle={subtitle}
      documentTitleParts={["Spent", property.name, tReports("realEstateTitle")]}
      options={
        <label className="flex cursor-pointer items-center gap-2 text-sm">
          <Checkbox
            checked={includeEntries}
            onCheckedChange={(checked) => setIncludeEntries(checked === true)}
          />
          {tReports("includeEntries")}
        </label>
      }
    >
      <div className="report-avoid-break grid grid-cols-5 gap-2">
        {tiles.map((tile) => (
          <div key={tile.key} className="rounded-2xl border border-border p-3">
            <div className="text-[10px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
              {t(`tiles.${tile.key}`)}
            </div>
            <div className={cn("mt-1 font-serif text-lg tracking-tight tabular-nums", tile.tone)}>
              <span dir="ltr">{tile.value}</span>
            </div>
            <div className="mt-0.5 text-[10px] leading-snug text-muted-foreground">{tile.caption}</div>
          </div>
        ))}
      </div>

      {hasData ? (
        <ReportSection title={t("chart.title")}>
          {/* 640px fits the A4 content width (182mm, about 688px) minus padding. */}
          <div className="px-2">
            <PropertyChartPrint months={ledger.months} width={640} />
          </div>
        </ReportSection>
      ) : null}

      <ReportSection title={t("table.title")} allowBreak>
        <MonthTable months={ledger.months} />
      </ReportSection>

      <div className="grid grid-cols-2 gap-6">
        <ReportSection title={t("purchase.title")}>
          <PurchaseList ledger={ledger} />
        </ReportSection>
        <ReportSection title={t("details.title")}>
          {property.details.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t("details.empty")}</p>
          ) : (
            <dl className="divide-y divide-border/60 text-sm">
              {property.details.map((detail, index) => (
                <div key={index} className="flex items-baseline justify-between gap-4 py-1.5">
                  <dt dir="auto" className="shrink-0 text-muted-foreground">
                    {detail.label}
                  </dt>
                  <dd dir="auto" className="min-w-0 break-words text-end font-medium">
                    {detail.value}
                  </dd>
                </div>
              ))}
            </dl>
          )}
        </ReportSection>
      </div>

      {includeEntries ? (
        <ReportSection title={tReports("entriesTitle")} allowBreak>
          <EntriesTable ledger={ledger} />
        </ReportSection>
      ) : null}
    </ReportShell>
  );
}

/** Oldest first, so the cumulative column reads top to bottom like a statement. */
function MonthTable({ months }: { months: LedgerMonth[] }) {
  const t = useTranslations("realEstate.table");
  const locale = useLocale() as Locale;
  return (
    <table className="w-full text-sm">
      <thead>
        <tr className="border-b border-border">
          <th className={`${TH} text-start`}>{t("month")}</th>
          <th className={`${TH} ${NUM}`}>{t("mortgage")}</th>
          <th className={`${TH} ${NUM}`}>{t("rent")}</th>
          <th className={`${TH} ${NUM}`}>{t("expenses")}</th>
          <th className={`${TH} ${NUM}`}>{t("balance")}</th>
          <th className={`${TH} ps-2 text-end`}>{t("cumulative")}</th>
        </tr>
      </thead>
      <tbody>
        {months.map((m) => (
          <tr key={m.month} className="border-b border-border/60 last:border-0">
            <td className={`${TD} whitespace-nowrap`}>{formatLedgerMonth(m.month, locale)}</td>
            <Amount className={`${TD} ${NUM}`} value={formatWholeSpend(-m.mortgage, locale)} zero={Math.round(m.mortgage) === 0} />
            <Amount className={`${TD} ${NUM}`} value={formatWholeSpend(m.rent, locale)} zero={Math.round(m.rent) === 0} />
            <Amount className={`${TD} ${NUM}`} value={formatWholeSpend(-m.expense, locale)} zero={Math.round(m.expense) === 0} />
            <Amount
              className={`${TD} ${NUM} font-medium`}
              value={formatSignedCurrency(m.balance, locale)}
              zero={Math.round(m.balance) === 0}
            />
            <td className={`${TD} ps-2 text-end tabular-nums`}>
              <span dir="ltr">{formatSignedCurrency(m.cumulative, locale)}</span>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Amount({ className, value, zero }: { className: string; value: string; zero: boolean }) {
  return (
    <td className={cn(className, zero && "text-muted-foreground")}>
      <span dir="ltr">{value}</span>
    </td>
  );
}

function PurchaseList({ ledger }: { ledger: PropertyLedger }) {
  const t = useTranslations("realEstate");
  const locale = useLocale() as Locale;
  const rows = ledger.months
    .flatMap((m) => m.rows)
    .filter((row) => row.role === "purchase")
    .sort(byDate);
  if (rows.length === 0) {
    return <p className="text-sm text-muted-foreground">{t("purchase.empty")}</p>;
  }
  return (
    <div className="text-sm">
      <ul className="divide-y divide-border/60">
        {rows.map((row) => (
          <li key={`${row.source}-${row.id}`} className="flex items-baseline gap-3 py-1.5">
            <span className="w-20 shrink-0 text-xs tabular-nums text-muted-foreground">
              {formatLedgerDay(row.date)}
            </span>
            <span dir="auto" className={cn("min-w-0 flex-1", !row.description && "text-muted-foreground")}>
              {row.description ? redactSensitiveDigits(row.description) : t("table.noDescription")}
            </span>
            <span className="shrink-0 tabular-nums">
              <span dir="ltr">{formatWholeSpend(-row.amount, locale)}</span>
            </span>
          </li>
        ))}
      </ul>
      <div className="mt-1 flex items-center justify-between gap-3 border-t border-border pt-2 font-semibold">
        <span>{t("purchase.total")}</span>
        <span className="tabular-nums">
          <span dir="ltr">{formatWholeSpend(-ledger.totals.purchase, locale)}</span>
        </span>
      </div>
    </div>
  );
}

function EntriesTable({ ledger }: { ledger: PropertyLedger }) {
  const t = useTranslations("realEstate");
  const tReports = useTranslations("reports");
  const locale = useLocale() as Locale;
  const rows = ledger.months.flatMap((m) => m.rows).sort(byDate);
  if (rows.length === 0) {
    return <p className="text-sm text-muted-foreground">{t("table.noEntries")}</p>;
  }
  return (
    <table className="w-full text-sm">
      <thead>
        <tr className="border-b border-border">
          <th className={`${TH} w-20 text-start`}>{tReports("colDate")}</th>
          <th className={`${TH} text-start`}>{tReports("colDescription")}</th>
          <th className={`${TH} w-36 text-start`}>{tReports("colType")}</th>
          <th className={`${TH} w-32 text-end`}>{tReports("colAmount")}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={`${row.source}-${row.id}`} className="border-b border-border/60 last:border-0">
            <td className={`${TD} whitespace-nowrap text-xs tabular-nums`}>{formatLedgerDay(row.date)}</td>
            {/* Bank descriptions can carry account or card digits, so they are masked. */}
            <td className={TD}>
              <span dir="auto" className={row.description ? undefined : "text-muted-foreground"}>
                {row.description ? redactSensitiveDigits(row.description) : t("table.noDescription")}
              </span>
            </td>
            <td className={`${TD} whitespace-nowrap text-xs`}>
              {t(`roles.${row.role}`)}
              <span className="text-muted-foreground"> · {t(`source.${row.source}`)}</span>
            </td>
            <td className={`${TD} text-end tabular-nums`}>
              <span dir="ltr">{formatSignedExact(row.amount, locale)}</span>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
