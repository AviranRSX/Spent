"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { Checkbox } from "@/components/ui/checkbox";
import { TripDailyChart } from "@/components/trips/trip-daily-chart";
import { TRIP_KEYS } from "@/components/trips/use-trip-actions";
import { getTripDetail } from "@/lib/api";
import { translateCategoryName } from "@/lib/i18n-data";
import { redactSensitiveDigits } from "@/lib/reports/redact";
import { joinReportParts } from "@/lib/reports/title";
import {
  formatOriginalAmount,
  formatTripAmount,
  formatTripDates,
  formatTripDay,
} from "@/lib/trips/format";
import { TRANSFERS_CATEGORY_NAME } from "@/lib/trips/summary";
import type { TripCategorySlice, TripDetail, TripMember } from "@/lib/trips/types";
import type { Locale } from "@/i18n/routing";
import { ReportMessage, ReportSection, ReportShell } from "./report-shell";

const PILL = "rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium";
const TH = "py-1.5 text-[10px] font-semibold uppercase tracking-[0.08em] text-muted-foreground";
const TD = "py-1.5 align-top";

export function TripReport({ tripId }: { tripId: number }) {
  const t = useTranslations("trips");
  const tReports = useTranslations("reports");
  const locale = useLocale() as Locale;
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const includeTransactions = searchParams.get("transactions") === "1";

  const detailQuery = useQuery({
    queryKey: TRIP_KEYS.detail(tripId),
    queryFn: () => getTripDetail(tripId),
    // A deleted trip answers 404; show the error at once instead of retrying.
    retry: false,
  });

  if (detailQuery.isLoading) {
    return <ReportMessage>{tReports("loading")}</ReportMessage>;
  }
  if (!detailQuery.data) {
    return (
      <ReportMessage>
        <p>{tReports("loadError")}</p>
        <Link href="/trips" className="text-foreground underline underline-offset-4">
          {tReports("backToApp")}
        </Link>
      </ReportMessage>
    );
  }

  const detail = detailQuery.data;
  const { trip } = detail;
  const dates = formatTripDates(trip.startDate, trip.endDate, locale);
  const subtitle = joinReportParts([
    tReports("tripTitle"),
    trip.country,
    dates,
    t("days", { count: detail.days }),
    trip.currency,
  ]);

  const setIncludeTransactions = (on: boolean) => {
    const params = new URLSearchParams(searchParams.toString());
    if (on) params.set("transactions", "1");
    else params.delete("transactions");
    const qs = params.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  };

  return (
    <ReportShell
      title={trip.name}
      subtitle={subtitle}
      documentTitleParts={["Spent", trip.name, dates]}
      options={
        <label className="flex cursor-pointer items-center gap-2 text-sm">
          <Checkbox
            checked={includeTransactions}
            onCheckedChange={(checked) => setIncludeTransactions(checked === true)}
          />
          {tReports("includeTransactions")}
        </label>
      }
    >
      <div className="report-avoid-break grid grid-cols-4 gap-3">
        <Kpi label={t("detail.kpiTotal")} value={formatTripAmount(detail.total, locale)} />
        <Kpi
          label={t("detail.kpiPerDay")}
          value={formatTripAmount(detail.perDay, locale)}
          caption={t("days", { count: detail.days })}
        />
        <Kpi label={t("detail.kpiBefore")} value={formatTripAmount(detail.before, locale)} />
        <Kpi label={t("detail.kpiDuring")} value={formatTripAmount(detail.during, locale)} />
      </div>
      {detail.pendingCount > 0 ? (
        <p className="text-xs text-muted-foreground">
          {t("detail.pendingNote", { count: detail.pendingCount })}
        </p>
      ) : null}

      <ReportSection title={t("detail.breakdownTitle")}>
        <BreakdownTable slices={detail.breakdown} />
      </ReportSection>

      <ReportSection title={t("detail.chartTitle")}>
        {/* Side padding keeps the first and last day labels from clipping on paper. */}
        <div className="px-4">
          {/* 640px fits the A4 content width (182mm, about 688px) minus padding. */}
          <TripDailyChart points={detail.daily} animate={false} fixedWidth={640} />
        </div>
      </ReportSection>

      {includeTransactions ? (
        <ReportSection title={t("detail.transactionsTitle")} allowBreak>
          <MembersTable detail={detail} />
        </ReportSection>
      ) : null}
    </ReportShell>
  );
}

function Kpi({ label, value, caption }: { label: string; value: string; caption?: string }) {
  return (
    <div className="rounded-2xl border border-border p-3">
      <div className="text-[10px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
        {label}
      </div>
      <div className="mt-1 font-serif text-xl tracking-tight">
        <span dir="ltr">{value}</span>
      </div>
      {caption ? <div className="mt-0.5 text-[11px] text-muted-foreground">{caption}</div> : null}
    </div>
  );
}

function BreakdownTable({ slices }: { slices: TripCategorySlice[] }) {
  const t = useTranslations("trips");
  const tCat = useTranslations("categoriesSeeded");
  const locale = useLocale() as Locale;

  const tReports = useTranslations("reports");
  if (slices.length === 0) {
    return <p className="text-sm text-muted-foreground">{t("detail.noMembers")}</p>;
  }
  return (
    <table className="w-full text-sm">
      <thead>
        <tr className="border-b border-border">
          <th className={`${TH} text-start`}>{tReports("colCategory")}</th>
          <th className={`${TH} text-end`}>{tReports("colPurchases")}</th>
          <th className={`${TH} w-16 text-end`}>{tReports("colShare")}</th>
          <th className={`${TH} w-28 text-end`}>{tReports("colAmount")}</th>
        </tr>
      </thead>
      <tbody>
        {slices.map((slice) => {
          const name = slice.name ? translateCategoryName(slice.name, tCat) : t("detail.uncategorized");
          const parent = slice.parentName ? translateCategoryName(slice.parentName, tCat) : null;
          const fill = slice.parentColor ?? slice.color ?? "var(--muted-foreground)";
          return (
            <tr key={slice.categoryId ?? "uncategorized"} className="border-b border-border/60 last:border-0">
              <td className={TD}>
                <span className="flex items-center gap-2">
                  <span aria-hidden="true" className="size-2 shrink-0 rounded-full" style={{ backgroundColor: fill }} />
                  <span className="font-medium">{name}</span>
                  {parent ? <span className="text-xs text-muted-foreground">{parent}</span> : null}
                </span>
              </td>
              <td className={`${TD} text-end text-xs text-muted-foreground tabular-nums`}>
                {slice.count}
              </td>
              <td className={`${TD} w-16 text-end text-xs text-muted-foreground tabular-nums`}>
                {Math.round(slice.share * 100)}%
              </td>
              <td className={`${TD} w-28 text-end tabular-nums`}>
                <span dir="ltr">{formatTripAmount(slice.amount, locale)}</span>
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function MembersTable({ detail }: { detail: TripDetail }) {
  const t = useTranslations("trips");
  const tReports = useTranslations("reports");
  if (detail.members.length === 0) {
    return <p className="text-sm text-muted-foreground">{t("detail.noMembers")}</p>;
  }
  const before = detail.members.filter((m) => m.phase === "before");
  const during = detail.members.filter((m) => m.phase === "during");
  const hasTransfers = detail.members.some((m) => m.categoryName === TRANSFERS_CATEGORY_NAME);

  return (
    <div className="space-y-2">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-border">
            <th className={`${TH} w-20 text-start`}>{tReports("colDate")}</th>
            <th className={`${TH} text-start`}>{tReports("colDescription")}</th>
            <th className={`${TH} w-36 text-start`}>{tReports("colCategory")}</th>
            <th className={`${TH} w-32 text-end`}>{tReports("colAmount")}</th>
          </tr>
        </thead>
        {before.length > 0 ? <MemberGroup title={t("detail.beforeGroup")} rows={before} /> : null}
        {during.length > 0 ? <MemberGroup title={t("detail.duringGroup")} rows={during} /> : null}
      </table>
      {hasTransfers ? (
        <p className="text-xs text-muted-foreground">{t("detail.notCountedTransfers")}</p>
      ) : null}
    </div>
  );
}

function MemberGroup({ title, rows }: { title: string; rows: TripMember[] }) {
  const t = useTranslations("trips");
  const tCat = useTranslations("categoriesSeeded");
  const locale = useLocale() as Locale;

  return (
    <tbody>
      <tr>
        <td colSpan={4} className="pb-1 pt-3 text-xs font-semibold text-muted-foreground">
          {title}
        </td>
      </tr>
      {rows.map((m) => {
        // Only these allowlisted fields are shown, so nothing identifying leaves the report.
        const transfer = m.categoryName === TRANSFERS_CATEGORY_NAME;
        const pending = m.status === "pending";
        const foreign = m.originalCurrency !== "ILS";
        return (
          <tr key={m.id} className={`border-b border-border/60 ${transfer || pending ? "text-muted-foreground" : ""}`}>
            <td className={`${TD} whitespace-nowrap text-xs`}>{formatTripDay(m.date, locale)}</td>
            <td className={TD}>
              <span dir="auto">{redactSensitiveDigits(m.description)}</span>
              {pending ? <span className={`${PILL} ms-1.5`}>{t("detail.pending")}</span> : null}
              {transfer ? <span className={`${PILL} ms-1.5`}>{t("detail.notCounted")}</span> : null}
            </td>
            <td className={`${TD} text-xs`}>
              {m.categoryName ? translateCategoryName(m.categoryName, tCat) : t("detail.uncategorized")}
            </td>
            <td className={`${TD} text-end tabular-nums`}>
              <span dir="ltr">{formatTripAmount(-m.chargedAmount, locale)}</span>
              {foreign ? (
                <div className="text-[11px] text-muted-foreground">
                  <span dir="ltr">{formatOriginalAmount(m.originalAmount, m.originalCurrency)}</span>
                </div>
              ) : null}
            </td>
          </tr>
        );
      })}
    </tbody>
  );
}
