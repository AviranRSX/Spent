"use client";

import { useState, type ReactNode } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { HelpCircle, X } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import { PageHeader } from "@/components/layout/app-shell";
import { Button } from "@/components/ui/button";
import { TransactionsTable } from "@/components/dashboard/transactions-table";
import { PeriodSelector } from "@/components/dashboard/period-selector";
import { AINotConnectedBanner } from "@/components/ai-not-connected-banner";
import { IS_MOBILE } from "@/lib/platform";
import { KpiCards } from "./kpi-cards";
import { WidgetsRow } from "./widgets-row";
import {
  getCategories,
  getTransactions,
  getTransactionAccountNumbers,
  getTransactionsSummary,
} from "@/lib/api";
import type { TransactionKindFilter } from "@/lib/api";
import { expandCategoryFilterIds } from "@/lib/transaction-filters";
import {
  nextSortState,
  type SortOrder,
  type TransactionSortField,
} from "@/lib/transaction-sort";
import {
  addMonths,
  formatMonthLabel,
  getMonthRange,
} from "@/lib/formatters";
import {
  reviewFilterQuery,
  type TransactionReviewFilter,
} from "@/lib/transaction-review-filter";
import { parseTransactionsUrlState } from "@/lib/transactions-url";
import { formatTripDates } from "@/lib/trips/format";
import { parseTransactionsRange } from "@/lib/trips/range-link";
import { monthKeyToDate } from "@/lib/home-month";
import type { TransactionSourceType } from "@/lib/transaction-source-types";
import type { Locale } from "@/i18n/routing";

// Matches Home's cash flow scope, so the KPIs here agree with Home's totals.
const DEFAULT_SOURCE_TYPE: TransactionSourceType = "all";

export function TransactionsPage() {
  const t = useTranslations("transactions");
  const locale = useLocale() as Locale;
  const searchParams = useSearchParams();
  // Deep links from Home (month, category, review queue) seed the filters once.
  const [initialFilters] = useState(() => parseTransactionsUrlState(searchParams));
  const tTrips = useTranslations("trips");
  const router = useRouter();
  // A trip's "Add transactions" link sets an explicit date range.
  const [range, setRange] = useState(() => parseTransactionsRange(searchParams));
  const [selectedDate, setSelectedDate] = useState(() =>
    initialFilters.month ? monthKeyToDate(initialFilters.month) : new Date()
  );
  const [search, setSearch] = useState("");
  const [categoryFilter, setCategoryFilter] = useState<number[]>(
    initialFilters.categoryIds
  );
  const [accountFilter, setAccountFilter] = useState<string[]>([]);
  const [page, setPage] = useState(0);
  const [kind, setKind] = useState<TransactionKindFilter>(
    initialFilters.kind ?? "expense"
  );
  const [reviewFilter, setReviewFilter] = useState<TransactionReviewFilter>(
    initialFilters.review
  );
  const [sourceType, setSourceType] = useState<TransactionSourceType>(
    initialFilters.source ?? DEFAULT_SOURCE_TYPE
  );
  const [sortField, setSortField] = useState<TransactionSortField>("date");
  const [sortOrder, setSortOrder] = useState<SortOrder>("desc");

  const filterOptions: { value: TransactionKindFilter; label: string }[] = [
    { value: "all", label: t("filterAll") },
    { value: "income", label: t("filterIncome") },
    { value: "expense", label: t("filterExpenses") },
  ];
  const monthRange = getMonthRange(selectedDate);
  const from = range?.from ?? monthRange.from;
  const to = range?.to ?? monthRange.to;

  const allCategoriesQuery = useQuery({
    queryKey: ["categories"],
    queryFn: () => getCategories(),
  });
  // Every account the workspace has, not just this month's, so the list stays put while paging months.
  const accountsQuery = useQuery({
    queryKey: ["transaction-account-numbers", "all"],
    queryFn: () => getTransactionAccountNumbers({}),
  });

  const expandedCategoryIds = expandCategoryFilterIds(
    categoryFilter,
    allCategoriesQuery.data ?? []
  );

  const transactionsQuery = useQuery({
    queryKey: [
      "transactions",
      from,
      to,
      search,
      categoryFilter,
      accountFilter,
      page,
      kind,
      reviewFilter,
      sortField,
      sortOrder,
      sourceType,
    ],
    queryFn: () =>
      getTransactions({
        from,
        to,
        search: search || undefined,
        categoryIds: expandedCategoryIds,
        accountNumbers:
          accountFilter.length > 0 ? accountFilter : undefined,
        limit: 50,
        offset: page * 50,
        kind,
        sourceType,
        ...reviewFilterQuery(reviewFilter),
        sort: sortField,
        order: sortOrder,
      }),
    placeholderData: keepPreviousData,
  });

  const summaryQuery = useQuery({
    queryKey: ["transactions-summary", from, to, sourceType],
    queryFn: () =>
      getTransactionsSummary({
        from,
        to,
        sourceType,
      }),
  });

  const categoriesQuery = useQuery({
    queryKey: ["categories", kind === "income" ? "income" : "expense"],
    queryFn: () =>
      kind === "income" ? getCategories("income") : getCategories("expense"),
  });

  const monthLabel = formatMonthLabel(selectedDate, locale);
  const reviewChipLabel =
    reviewFilter === "uncategorized"
      ? t("reviewUncategorized")
      : reviewFilter === "lowConfidence"
        ? t("reviewLowConfidence")
        : t("pendingReview");
  const sourceChipLabel =
    sourceType === "card"
      ? t("sourceCards")
      : sourceType === "bank"
        ? t("sourceBanks")
        : t("sourceAll");

  const summaryInitialLoading =
    summaryQuery.isPending && summaryQuery.data === undefined;
  const tableInitialLoading =
    transactionsQuery.isPending && transactionsQuery.data === undefined;

  return (
    <>
      <PageHeader
        title={t("pageTitle")}
        meta={range ? formatTripDates(range.from, range.to, locale) : monthLabel}
        actions={
          range ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setRange(null);
                setSourceType(DEFAULT_SOURCE_TYPE);
                setPage(0);
                router.replace("/transactions");
              }}
            >
              {tTrips("range.clear")}
            </Button>
          ) : (
            <PeriodSelector
              label={monthLabel}
              onPrev={() => setSelectedDate((d) => addMonths(d, -1))}
              onNext={() => setSelectedDate((d) => addMonths(d, 1))}
            />
          )
        }
      />

      <div className="space-y-6 p-4 md:p-6 lg:p-8">
        {!IS_MOBILE && <AINotConnectedBanner />}
        <KpiCards summary={summaryQuery.data} loading={summaryInitialLoading} />

        <WidgetsRow
          summary={summaryQuery.data}
          loading={summaryInitialLoading}
          onReviewNow={() => {
            setReviewFilter("pending");
            setKind("all");
            setSearch("");
            setCategoryFilter([]);
            setAccountFilter([]);
            setPage(0);
          }}
        />

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex flex-wrap items-center gap-1.5 rounded-full border border-border bg-card p-1">
            {filterOptions.map((opt) => {
              const active = kind === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => {
                    setKind(opt.value);
                    setReviewFilter("all");
                    setPage(0);
                    setCategoryFilter([]);
                  }}
                  className={`${
                    active
                      ? "rounded-full bg-foreground px-4 py-1.5 text-xs font-medium text-background transition-colors"
                      : "rounded-full px-4 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  }${IS_MOBILE ? " min-h-11" : ""}`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          {reviewFilter !== "all" ? (
            <FilterChip
              icon={
                <HelpCircle
                  className="size-3.5"
                  style={{ color: "var(--status-heads-up)" }}
                  aria-hidden="true"
                />
              }
              label={reviewChipLabel}
              onClear={() => {
                setReviewFilter("all");
                setPage(0);
              }}
            />
          ) : null}
          {sourceType !== DEFAULT_SOURCE_TYPE ? (
            <FilterChip
              label={sourceChipLabel}
              onClear={() => {
                setSourceType(DEFAULT_SOURCE_TYPE);
                setPage(0);
              }}
            />
          ) : null}
        </div>

        <TransactionsTable
          transactions={transactionsQuery.data?.transactions ?? []}
          total={transactionsQuery.data?.total ?? 0}
          categories={categoriesQuery.data ?? []}
          accountOptions={accountsQuery.data ?? []}
          loading={tableInitialLoading}
          isFetching={transactionsQuery.isFetching}
          sortField={sortField}
          sortOrder={sortOrder}
          onSortChange={(field) => {
            const next = nextSortState(sortField, sortOrder, field);
            setSortField(next.field);
            setSortOrder(next.order);
            setPage(0);
          }}
          search={search}
          onSearchChange={setSearch}
          categoryFilter={categoryFilter}
          onCategoryFilterChange={(ids) => {
            setCategoryFilter(ids);
            setPage(0);
          }}
          accountFilter={accountFilter}
          onAccountFilterChange={(ids) => {
            setAccountFilter(ids);
            setPage(0);
          }}
          page={page}
          onPageChange={setPage}
        />
      </div>
    </>
  );
}

function FilterChip({
  icon,
  label,
  onClear,
}: {
  icon?: ReactNode;
  label: string;
  onClear: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClear}
      className="inline-flex h-9 items-center gap-1.5 rounded-full border border-border bg-card px-3 text-xs font-medium text-foreground shadow-sm transition-colors hover:bg-accent"
    >
      {icon}
      {label}
      <X className="size-3.5 text-muted-foreground" aria-hidden="true" />
    </button>
  );
}
