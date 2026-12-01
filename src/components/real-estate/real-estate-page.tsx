"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { Pencil } from "lucide-react";
import { PageHeader } from "@/components/layout/app-shell";
import { ExportPdfButton } from "@/components/reports/export-pdf-button";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { getRealEstate } from "@/lib/api";
import { IS_MOBILE } from "@/lib/platform";
import type { PropertyLedger } from "@/lib/real-estate/ledger";
import type { Property } from "@/lib/real-estate/types";
import type { Locale } from "@/i18n/routing";
import { PropertyChart } from "./property-chart";
import { PropertyDetails, PurchaseCosts } from "./property-details";
import { PropertyEmptyState } from "./property-empty-state";
import { PropertyEntries } from "./property-entries";
import { PropertyFormDialog } from "./property-form-dialog";
import { PropertyMonthTable } from "./property-month-table";
import { PropertyTiles } from "./property-tiles";
import { formatLedgerMonth, REAL_ESTATE_KEY } from "./use-real-estate";

function currentMonthKey(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
}

export function RealEstatePage() {
  const t = useTranslations("realEstate");
  const query = useQuery({ queryKey: REAL_ESTATE_KEY, queryFn: getRealEstate });

  let body;
  if (query.isPending) {
    body = <LoadingState />;
  } else if (!query.data) {
    body = (
      <p className="rounded-3xl border border-border bg-card p-6 text-sm text-muted-foreground">
        {t("loadError")}
      </p>
    );
  } else if (!query.data.property || !query.data.ledger) {
    body = <PropertyEmptyState />;
  } else {
    body = <PropertyView property={query.data.property} ledger={query.data.ledger} />;
  }

  return (
    <>
      <PageHeader title={t("pageTitle")} />
      <div className="p-4 md:p-6 lg:p-8">{body}</div>
    </>
  );
}

function PropertyView({ property, ledger }: { property: Property; ledger: PropertyLedger }) {
  const currentMonth = currentMonthKey();
  return (
    <div className="space-y-6">
      <PropertyHeader property={property} ledger={ledger} />
      <PropertyTiles ledger={ledger} />
      <PropertyChart months={ledger.months} currentMonth={currentMonth} />
      <PropertyMonthTable months={ledger.months} currentMonth={currentMonth} />
      <div className="grid gap-6 lg:grid-cols-2">
        <PurchaseCosts ledger={ledger} />
        <PropertyDetails property={property} />
      </div>
      <PropertyEntries ledger={ledger} />
    </div>
  );
}

function PropertyHeader({ property, ledger }: { property: Property; ledger: PropertyLedger }) {
  const t = useTranslations("realEstate");
  const locale = useLocale() as Locale;
  const [editing, setEditing] = useState(false);
  const sinceMonth = property.purchaseDate?.slice(0, 7) ?? ledger.months[0]?.month ?? null;
  const monthCount = sinceMonth ? ledger.months.filter((m) => m.month >= sinceMonth).length : 0;

  return (
    <>
      <div className="flex flex-col gap-4 rounded-3xl border border-border bg-card p-5 md:flex-row md:items-start md:justify-between md:p-6">
        <div className="min-w-0 space-y-1.5">
          <h2 dir="auto" className="truncate font-serif text-3xl tracking-tight">
            {property.name}
          </h2>
          {sinceMonth ? (
            <p className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-sm text-muted-foreground">
              <span>{t("since", { month: formatLedgerMonth(sinceMonth, locale) })}</span>
              <span aria-hidden="true">·</span>
              <span>{t("monthsHeld", { count: monthCount })}</span>
            </p>
          ) : null}
        </div>
        {/* The property is edited on the PC only. */}
        {!IS_MOBILE ? (
          <div className="flex flex-wrap items-center gap-2 self-start">
            <ExportPdfButton href="/report/real-estate" />
            <Button variant="outline" size="sm" onClick={() => setEditing(true)} className="gap-1.5">
              <Pencil className="size-3.5" aria-hidden="true" />
              {t("editProperty")}
            </Button>
          </div>
        ) : null}
      </div>
      {editing ? <PropertyFormDialog property={property} onClose={() => setEditing(false)} /> : null}
    </>
  );
}

function LoadingState() {
  return (
    <div className="space-y-6">
      <Skeleton className="h-24 rounded-3xl" />
      <div className="grid grid-cols-2 gap-4 md:gap-5 lg:grid-cols-5 lg:gap-6">
        {[0, 1, 2, 3, 4].map((i) => (
          <Skeleton key={i} className={i === 4 ? "col-span-2 h-28 rounded-3xl lg:col-span-1" : "h-28 rounded-3xl"} />
        ))}
      </div>
      <Skeleton className="h-80 rounded-3xl" />
      <Skeleton className="h-96 rounded-3xl" />
    </div>
  );
}
