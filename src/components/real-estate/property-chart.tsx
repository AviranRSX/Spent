"use client";

import type { ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import {
  Bar,
  CartesianGrid,
  ComposedChart,
  Line,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { CardShell } from "@/components/home/card-shell";
import { useIsMobile } from "@/hooks/use-mobile";
import { formatCompactCurrency, formatSignedCurrency, formatWholeSpend } from "@/lib/formatters";
import type { LedgerMonth } from "@/lib/real-estate/ledger";
import type { Locale } from "@/i18n/routing";
import { formatLedgerMonth } from "./use-real-estate";

const RENT_COLOR = "var(--chart-income)";
const MORTGAGE_COLOR = "var(--chart-expense)";
const CUMULATIVE_COLOR = "var(--foreground)";
/** At phone width years of thin bars turn into hairlines, so only the last year is drawn. */
const NARROW_MONTHS = 12;

interface ChartPoint {
  month: string;
  rent: number;
  /** Shown as a positive bar next to rent; a refund month can dip below zero. */
  mortgage: number;
  cumulative: number;
  isCurrent: boolean;
}

export function PropertyChart({ months, currentMonth }: { months: LedgerMonth[]; currentMonth: string }) {
  const t = useTranslations("realEstate");
  const locale = useLocale() as Locale;
  const narrow = useIsMobile();
  const shown = narrow && months.length > NARROW_MONTHS ? months.slice(-NARROW_MONTHS) : months;
  const trimmed = shown.length < months.length;

  const data = toChartPoints(shown, currentMonth);
  const hasData = months.some((m) => m.rows.length > 0);

  if (!hasData) {
    return (
      <CardShell label={t("chart.title")}>
        <div className="flex flex-1 items-center justify-center py-10 text-sm text-muted-foreground">
          {t("chart.empty")}
        </div>
      </CardShell>
    );
  }

  const from = formatLedgerMonth(data[0].month, locale);
  const to = formatLedgerMonth(data[data.length - 1].month, locale);

  return (
    <CardShell label={t("chart.title")} action={<ChartLegend />}>
      <figure className="m-0">
        <figcaption className="sr-only">{t("chart.label", { from, to })}</figcaption>
        <div className="h-60 w-full md:h-72">
          <PropertyChartPlot data={data} />
        </div>
        {trimmed ? (
          <p className="mt-2 text-xs text-muted-foreground">
            {t("chart.lastMonths", { count: NARROW_MONTHS })}
          </p>
        ) : null}
      </figure>
    </CardShell>
  );
}

/** Every month, sized for an A4 report. */
export function PropertyChartPrint({ months, width }: { months: LedgerMonth[]; width: number }) {
  return (
    <div className="space-y-2">
      <ChartLegend />
      <div className="h-64">
        <PropertyChartPlot data={toChartPoints(months, "")} fixedWidth={width} />
      </div>
    </div>
  );
}

function toChartPoints(months: LedgerMonth[], currentMonth: string): ChartPoint[] {
  return months.map((m) => ({
    month: m.month,
    rent: m.rent,
    mortgage: -m.mortgage,
    cumulative: m.cumulative,
    isCurrent: m.month === currentMonth,
  }));
}

function PropertyChartPlot({ data, fixedWidth }: { data: ChartPoint[]; fixedWidth?: number }) {
  const t = useTranslations("realEstate");
  const locale = useLocale() as Locale;
  const isRtl = locale === "he";
  return (
    // The chart is mirrored by hand (reversed axis, swapped sides). An RTL
    // parent would also flip SVG text anchors and push ticks into the plot.
    <div className="h-full w-full" dir="ltr">
          <ResponsiveContainer width={fixedWidth ?? "100%"} height="100%">
            <ComposedChart
              data={data}
              margin={{ top: 8, right: 8, bottom: 0, left: 8 }}
              barGap={2}
              barCategoryGap="24%"
            >
              <CartesianGrid vertical={false} stroke="var(--border)" />
              <XAxis
                dataKey="month"
                reversed={isRtl}
                axisLine={false}
                tickLine={false}
                interval="preserveStartEnd"
                minTickGap={12}
                tick={{ fontSize: 11, fill: "var(--muted-foreground)" }}
                tickFormatter={(month: string) => formatLedgerMonth(month, locale)}
              />
              {/* Monthly flows and the running balance differ by orders of
                  magnitude (the purchase month alone), so each gets its own axis. */}
              <YAxis
                yAxisId="flow"
                orientation={isRtl ? "right" : "left"}
                axisLine={false}
                tickLine={false}
                width={60}
                tickCount={5}
                tick={{ fontSize: 11, fill: "var(--muted-foreground)" }}
                tickFormatter={(value: number) => formatCompactCurrency(value, locale)}
              />
              <YAxis
                yAxisId="cumulative"
                orientation={isRtl ? "left" : "right"}
                axisLine={false}
                tickLine={false}
                width={68}
                tickCount={5}
                tick={{ fontSize: 11, fill: "var(--muted-foreground)" }}
                tickFormatter={(value: number) => formatCompactCurrency(value, locale)}
              />
              <ReferenceLine
                yAxisId="flow"
                y={0}
                stroke="var(--muted-foreground)"
                strokeOpacity={0.4}
              />
              <Tooltip
                cursor={{ fill: "var(--muted)", opacity: 0.5 }}
                content={({ active, payload }) => {
                  if (!active || !payload?.length) return null;
                  return <PointTooltip point={payload[0].payload as ChartPoint} locale={locale} />;
                }}
              />
              <Bar
                yAxisId="flow"
                dataKey="rent"
                name={t("chart.rent")}
                fill={RENT_COLOR}
                radius={[4, 4, 0, 0]}
                maxBarSize={20}
                isAnimationActive={false}
              />
              <Bar
                yAxisId="flow"
                dataKey="mortgage"
                name={t("chart.mortgage")}
                fill={MORTGAGE_COLOR}
                radius={[4, 4, 0, 0]}
                maxBarSize={20}
                isAnimationActive={false}
              />
              <Line
                yAxisId="cumulative"
                type="linear"
                dataKey="cumulative"
                name={t("chart.cumulative")}
                stroke={CUMULATIVE_COLOR}
                strokeWidth={2}
                strokeLinecap="round"
                strokeLinejoin="round"
                dot={false}
                activeDot={{ r: 5, fill: CUMULATIVE_COLOR, stroke: "var(--card)", strokeWidth: 2 }}
                isAnimationActive={false}
              />
            </ComposedChart>
          </ResponsiveContainer>
    </div>
  );
}

function ChartLegend() {
  const t = useTranslations("realEstate.chart");
  return (
    <div className="flex flex-wrap items-center justify-end gap-3 text-[11px] text-muted-foreground">
      <LegendItem label={t("rent")}>
        <span className="h-2.5 w-2.5 rounded-sm" style={{ backgroundColor: RENT_COLOR }} />
      </LegendItem>
      <LegendItem label={t("mortgage")}>
        <span className="h-2.5 w-2.5 rounded-sm" style={{ backgroundColor: MORTGAGE_COLOR }} />
      </LegendItem>
      <LegendItem label={t("cumulative")}>
        <span className="h-0.5 w-3 rounded-full" style={{ backgroundColor: CUMULATIVE_COLOR }} />
      </LegendItem>
    </div>
  );
}

function LegendItem({ label, children }: { label: string; children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span aria-hidden className="inline-flex items-center">
        {children}
      </span>
      {label}
    </span>
  );
}

function PointTooltip({ point, locale }: { point: ChartPoint; locale: Locale }) {
  const t = useTranslations("realEstate");
  return (
    <div
      dir={locale === "he" ? "rtl" : "ltr"}
      className="min-w-44 rounded-lg border border-border bg-popover px-3 py-2 text-xs shadow-md"
    >
      <div className="mb-1.5 font-medium text-popover-foreground">
        {formatLedgerMonth(point.month, locale)}
        {point.isCurrent ? ` ${t("soFar")}` : ""}
      </div>
      <TooltipRow color={RENT_COLOR} label={t("chart.rent")} value={formatWholeSpend(point.rent, locale)} />
      <TooltipRow
        color={MORTGAGE_COLOR}
        label={t("chart.mortgage")}
        value={formatWholeSpend(point.mortgage, locale)}
      />
      <TooltipRow
        color={CUMULATIVE_COLOR}
        label={t("chart.cumulative")}
        value={formatSignedCurrency(point.cumulative, locale)}
      />
    </div>
  );
}

function TooltipRow({ color, label, value }: { color: string; label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-4 py-0.5">
      <span className="flex items-center gap-1.5 text-muted-foreground">
        <span className="h-0.5 w-3 rounded-full" style={{ backgroundColor: color }} aria-hidden />
        {label}
      </span>
      <span dir="ltr" className="font-medium tabular-nums text-popover-foreground">
        {value}
      </span>
    </div>
  );
}
