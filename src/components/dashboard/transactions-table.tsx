"use client";

import { useState } from "react";
import Link from "next/link";
import { useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { Checkbox } from "@/components/ui/checkbox";
import {
  MoreHorizontal,
  Plane,
  HelpCircle,
  Check,
  ArrowDownRight,
  ArrowUpRight,
  Wallet,
  Tags,
  Repeat,
  type LucideIcon,
} from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { formatCurrency, formatDate } from "@/lib/formatters";
import { isMoneyIn } from "@/lib/money-direction";
import { getForeignOriginal } from "@/lib/currency";
import { formatOriginalAmount } from "@/lib/trips/format";
import type { TransactionAccount } from "@/lib/api";
import {
  updateTransactionCategory,
  setTransactionKind,
  approveTransactionCategory,
  getCategories,
  getTripMemberships,
} from "@/lib/api";
import { TripBulkBar } from "@/components/trips/trip-bulk-bar";
import { CrossKindMenuItems } from "@/components/transactions/cross-kind-menu-items";
import { CreateRuleDialog } from "@/components/transactions/create-rule-dialog";
import { pickerCategories } from "@/lib/category-kind";
import { TripCategoryPrompt } from "@/components/trips/trip-category-prompt";
import { TRIP_KEYS, useInvalidateTrips } from "@/components/trips/use-trip-actions";
import { isTravelCategory, tripPromptSuggestions } from "@/lib/trips/prompt";
import type { TripRef } from "@/lib/trips/types";
import { translateCategoryName, translateProviderName } from "@/lib/i18n-data";
import {
  getAccountDisplayLabel,
  TransactionSourceCell,
} from "@/components/transactions/transaction-source-cell";
import {
  TransactionMultiFilter,
  MultiFilterOption,
} from "@/components/transactions/transaction-multi-filter";
import {
  formatMultiFilterDisplay,
  getCategoryDescendantIds,
  isCategoryFilterChecked,
  toggleCategoryFilterSelection,
} from "@/lib/transaction-filters";
import { SortableTableHead } from "@/components/transactions/sortable-table-head";
import type { SortOrder, TransactionSortField } from "@/lib/transaction-sort";
import { cn } from "@/lib/utils";
import { IS_MOBILE } from "@/lib/platform";
import { ProviderBadge } from "@/components/setup/provider-badge";
import { getTransactionProviderLabel } from "@/lib/transaction-source-types";
import type { TransactionWithCategory, Category } from "@/lib/types";
import { BANK_PROVIDERS } from "@/lib/types";
import type { Locale } from "@/i18n/routing";

type Kind = "expense" | "income" | "transfer";

interface TransactionsTableProps {
  transactions: TransactionWithCategory[];
  total: number;
  categories: Category[];
  /** Accounts (bank accounts or card last-4 digits) offered in the account filter. */
  accountOptions: TransactionAccount[];
  loading: boolean;
  search: string;
  onSearchChange: (search: string) => void;
  categoryFilter: number[];
  onCategoryFilterChange: (categoryIds: number[]) => void;
  accountFilter: string[];
  onAccountFilterChange: (accountNumbers: string[]) => void;
  /** Defaults to "Account"; the credit card view calls it "Card". */
  accountFilterLabel?: string;
  accountFilterIcon?: LucideIcon;
  page: number;
  onPageChange: (page: number) => void;
  sortField: TransactionSortField;
  sortOrder: SortOrder;
  onSortChange: (field: TransactionSortField) => void;
  isFetching?: boolean;
  showAccountNumber?: boolean;
}

const PAGE_SIZE = 50;

export function TransactionsTable({
  transactions,
  total,
  categories,
  accountOptions: accountChoices,
  loading,
  search,
  onSearchChange,
  categoryFilter,
  onCategoryFilterChange,
  accountFilter,
  onAccountFilterChange,
  accountFilterLabel,
  accountFilterIcon = Wallet,
  page,
  onPageChange,
  sortField,
  sortOrder,
  onSortChange,
  isFetching = false,
  showAccountNumber = false,
}: TransactionsTableProps) {
  const t = useTranslations("transactions");
  const tCat = useTranslations("categoriesSeeded");
  const tBanks = useTranslations("banks");
  const locale = useLocale() as Locale;
  const queryClient = useQueryClient();
  const [updatingId, setUpdatingId] = useState<number | null>(null);
  const tTrips = useTranslations("trips");
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<number>>(() => new Set());
  const pageIds = transactions.map((txn) => txn.id);
  // Selection is scoped to the visible page: ids left over from another page
  // or filter are simply not shown or acted on.
  const selectedOnPage = transactions.filter((txn) => selectedIds.has(txn.id));
  const allOnPageSelected = pageIds.length > 0 && selectedOnPage.length === pageIds.length;
  const someOnPageSelected = selectedOnPage.length > 0 && !allOnPageSelected;

  const toggleRow = (id: number, checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };
  const togglePage = (checked: boolean) => {
    setSelectedIds(checked ? new Set(pageIds) : new Set());
  };

  const invalidateTrips = useInvalidateTrips();
  const [tripPrompt, setTripPrompt] = useState<{
    transaction: TransactionWithCategory;
    categoryName: string;
    suggestions: TripRef[];
  } | null>(null);
  const [ruleTxn, setRuleTxn] = useState<TransactionWithCategory | null>(null);

  const tripInfoQuery = useQuery({
    queryKey: [...TRIP_KEYS.memberships, pageIds],
    queryFn: () => getTripMemberships(pageIds),
    enabled: pageIds.length > 0,
  });
  const tripInfo = tripInfoQuery.data ?? {};
  const totalPages = Math.ceil(total / PAGE_SIZE);

  const otherKinds: Record<Kind, Array<{ value: Kind; label: string }>> = {
    expense: [
      { value: "income", label: t("markAsIncome") },
      { value: "transfer", label: t("markAsTransfer") },
    ],
    income: [
      { value: "expense", label: t("markAsExpense") },
      { value: "transfer", label: t("markAsTransfer") },
    ],
    transfer: [
      { value: "expense", label: t("markAsExpense") },
      { value: "income", label: t("markAsIncome") },
    ],
  };

  const handleCategoryChange = async (txn: TransactionWithCategory, category: Category) => {
    setUpdatingId(txn.id);
    try {
      await updateTransactionCategory(txn.id, category.id);
      queryClient.invalidateQueries({ queryKey: ["transactions"] });
      queryClient.invalidateQueries({ queryKey: ["summary"] });
      queryClient.invalidateQueries({ queryKey: ["transactions-summary"] });
      if (category.kind !== txn.kind) {
        // A cross-kind move changes income and expense totals.
        queryClient.invalidateQueries({ queryKey: ["home"] });
        queryClient.invalidateQueries({ queryKey: ["real-estate"] });
      }
      // A category change can move a row into or out of the needs-a-trip queue.
      invalidateTrips();
      // The trip prompt assigns trips, which the phone leaves to the PC.
      const isTravel = isTravelCategory(category.id, expenseCategoriesQuery.data ?? []);
      if (!IS_MOBILE && isTravel) {
        try {
          const info = await getTripMemberships([txn.id]);
          const suggestions = tripPromptSuggestions(isTravel, info[txn.id]);
          if (suggestions) {
            setTripPrompt({ transaction: txn, categoryName: category.name, suggestions });
          }
        } catch {
          // The category is saved; the trip prompt is optional.
        }
      }
    } finally {
      setUpdatingId(null);
    }
  };

  const handleKindChange = async (txnId: number, next: Kind) => {
    setUpdatingId(txnId);
    try {
      await setTransactionKind(txnId, next);
      queryClient.invalidateQueries({ queryKey: ["transactions"] });
      queryClient.invalidateQueries({ queryKey: ["summary"] });
      queryClient.invalidateQueries({ queryKey: ["transactions-summary"] });
      queryClient.invalidateQueries({ queryKey: ["categories"] });
      invalidateTrips();
    } finally {
      setUpdatingId(null);
    }
  };

  const handleApprove = async (txnId: number) => {
    setUpdatingId(txnId);
    try {
      await approveTransactionCategory(txnId);
      queryClient.invalidateQueries({ queryKey: ["transactions"] });
      queryClient.invalidateQueries({ queryKey: ["summary"] });
      queryClient.invalidateQueries({ queryKey: ["transactions-summary"] });
    } finally {
      setUpdatingId(null);
    }
  };

  const incomeCategoriesQuery = useQuery({
    queryKey: ["categories", "income"],
    queryFn: () => getCategories("income"),
  });
  const expenseCategoriesQuery = useQuery({
    queryKey: ["categories", "expense"],
    queryFn: () => getCategories("expense"),
  });

  const categoriesForKind = (rowKind: Kind): Category[] => {
    if (rowKind === "income") return incomeCategoriesQuery.data ?? [];
    if (rowKind === "expense") return expenseCategoriesQuery.data ?? [];
    return [];
  };
  const crossKindFor = (txn: TransactionWithCategory, rowKind: "expense" | "income") =>
    pickerCategories(
      rowKind,
      categoriesForKind(rowKind),
      categoriesForKind(rowKind === "income" ? "expense" : "income"),
      txn.naturalKind
    );
  const crossKindProps = (groups: { crossKind: Category[]; moveBack: boolean }) => ({
    categories: groups.crossKind,
    moveBack: groups.moveBack,
  });

  const accountOptions = accountChoices
    .map((account) => {
      const info = BANK_PROVIDERS.find((b) => b.id === account.provider);
      const providerName =
        getTransactionProviderLabel(account.provider) ??
        translateProviderName(account.provider, info?.name ?? account.provider, tBanks);
      const { primary } = getAccountDisplayLabel(providerName, account.label);
      return { account, info, primary };
    })
    .sort(
      (a, b) =>
        a.primary.localeCompare(b.primary) ||
        a.account.accountNumber.localeCompare(b.account.accountNumber)
    );

  // An active filter stays visible even if its account left the list.
  const showAccountFilter = accountOptions.length > 1 || accountFilter.length > 0;

  const toggleAccountNumber = (accountNumber: string) =>
    onAccountFilterChange(
      accountFilter.includes(accountNumber)
        ? accountFilter.filter((x) => x !== accountNumber)
        : [...accountFilter, accountNumber]
    );

  const accountLabels = accountFilter.map((accountNumber) => {
    const option = accountOptions.find((o) => o.account.accountNumber === accountNumber);
    return option ? `${option.primary} ${accountNumber}` : accountNumber;
  });

  const accountDisplayValue = formatMultiFilterDisplay(
    accountLabels,
    t("filterAny"),
    (count) => t("filterSelectedCount", { count })
  );

  const categoryLabels = categoryFilter
    .map((id) => categories.find((c) => c.id === id))
    .filter((c): c is Category => c != null)
    .map((c) => translateCategoryName(c.name, tCat));

  const categoryDisplayValue = formatMultiFilterDisplay(
    categoryLabels,
    t("filterAny"),
    (count) => t("filterSelectedCount", { count })
  );

  const hasActiveFilters =
    categoryFilter.length > 0 || accountFilter.length > 0;

  const handleClearFilters = () => {
    onCategoryFilterChange([]);
    onAccountFilterChange([]);
    onPageChange(0);
  };

  const allCategoryIds = [
    ...new Set(
      categories.flatMap((c) => getCategoryDescendantIds(c.id, categories))
    ),
  ];
  const allAccountNumbers = [
    ...new Set(accountOptions.map((o) => o.account.accountNumber)),
  ];

  const renderCategoryFilterOptions = (
    parentId: number | null,
    depth: number
  ): React.ReactNode[] => {
    const items = categories
      .filter((c) => c.parentId === parentId)
      .sort((a, b) => a.name.localeCompare(b.name));
    const nodes: React.ReactNode[] = [];
    for (const cat of items) {
      const hasChildren = categories.some((c) => c.parentId === cat.id);
      const name = translateCategoryName(cat.name, tCat);
      nodes.push(
        <MultiFilterOption
          key={cat.id}
          selected={isCategoryFilterChecked(
            cat.id,
            categoryFilter,
            categories
          )}
          onToggle={() =>
            onCategoryFilterChange(
              toggleCategoryFilterSelection(
                categoryFilter,
                cat.id,
                categories
              )
            )
          }
          className={depth > 0 ? "ps-2" : undefined}
        >
          <div
            className={cn(
              "flex items-center gap-2",
              hasChildren && "font-semibold"
            )}
            style={{ paddingInlineStart: depth > 0 ? depth * 12 : 0 }}
          >
            <div
              className="h-2 w-2 shrink-0 rounded-full"
              style={{ backgroundColor: cat.color }}
            />
            {name}
          </div>
        </MultiFilterOption>
      );
      nodes.push(...renderCategoryFilterOptions(cat.id, depth + 1));
    }
    return nodes;
  };

  // Category picker and approve: the two writes the phone keeps.
  const renderCategoryControls = (
    txn: TransactionWithCategory,
    categoryKind: Kind,
    categoryName: string
  ) => (
    <div className="flex items-center gap-1.5">
      <DropdownMenu>
        <DropdownMenuTrigger
          className="inline-flex"
          disabled={updatingId === txn.id}
        >
          <Badge
            variant="outline"
            className="cursor-pointer transition-colors hover:bg-accent"
            style={
              txn.categoryColor
                ? {
                    borderColor: txn.categoryColor + "40",
                    backgroundColor: txn.categoryColor + "15",
                    color: txn.categoryColor,
                  }
                : undefined
            }
          >
            {categoryName}
          </Badge>
        </DropdownMenuTrigger>
        {/* The trigger is a small badge; size the list to its names instead. */}
        <DropdownMenuContent align="start" className="w-auto min-w-48">
          {categoriesForKind(categoryKind).map((cat) => (
            <DropdownMenuItem
              key={cat.id}
              onClick={() =>
                handleCategoryChange(txn, cat)
              }
            >
              <div
                className="me-2 h-2 w-2 rounded-full"
                style={{ backgroundColor: cat.color }}
              />
              {translateCategoryName(cat.name, tCat)}
            </DropdownMenuItem>
          ))}
          <CrossKindMenuItems
            rowKind={categoryKind === "income" ? "income" : "expense"}
            {...crossKindProps(crossKindFor(txn, categoryKind === "income" ? "income" : "expense"))}
            currentCategoryId={txn.categoryId}
            onPick={(cat) => handleCategoryChange(txn, cat)}
          />
        </DropdownMenuContent>
      </DropdownMenu>
      {txn.needsReview && (
        <Button
          size="sm"
          variant="outline"
          onClick={() => handleApprove(txn.id)}
          disabled={updatingId === txn.id}
          className="h-6 gap-1 px-2 text-[11px] font-medium"
          style={{
            borderColor:
              "color-mix(in oklch, var(--status-on-track) 35%, transparent)",
            color: "var(--status-on-track)",
          }}
          title={t("rowApproveTooltip")}
        >
          <Check className="h-3 w-3" />
          {t("rowApprove")}
        </Button>
      )}
    </div>
  );

  return (
    <>
      <Card className="rounded-2xl border border-border bg-card shadow-none">
        <CardHeader>
          <div
            className={cn(
              "flex items-center justify-between gap-4",
              IS_MOBILE && "flex-col items-stretch gap-3"
            )}
          >
            <CardTitle className="font-serif text-2xl font-normal">
              {t("pageTitle")}
            </CardTitle>
            <div className={cn("flex items-center gap-2", IS_MOBILE && "flex-wrap")}>
              <Input
                placeholder={t("search")}
                value={search}
                onChange={(e) => {
                  onSearchChange(e.target.value);
                  onPageChange(0);
                }}
                className={IS_MOBILE ? "w-full" : "h-8 w-[200px]"}
              />
              {showAccountFilter ? (
                <TransactionMultiFilter
                  label={accountFilterLabel ?? t("filterAccount")}
                  icon={accountFilterIcon}
                  displayValue={accountDisplayValue}
                  triggerClassName="w-[200px]"
                  selectAllLabel={t("filterSelectAll")}
                  clearLabel={t("filterClearSelection")}
                  onSelectAll={() => {
                    onAccountFilterChange(allAccountNumbers);
                    onPageChange(0);
                  }}
                  onClear={() => {
                    onAccountFilterChange([]);
                    onPageChange(0);
                  }}
                >
                  {accountOptions.map(({ account, info, primary }) => (
                    <MultiFilterOption
                      key={`${account.provider}:${account.accountNumber}`}
                      selected={accountFilter.includes(account.accountNumber)}
                      onToggle={() => {
                        toggleAccountNumber(account.accountNumber);
                        onPageChange(0);
                      }}
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        {info ? (
                          <ProviderBadge
                            color={info.color}
                            name={primary}
                            domain={info.domain}
                            size={16}
                            radius={5}
                          />
                        ) : null}
                        <span className="truncate">{primary}</span>
                        <span
                          dir="ltr"
                          className="ms-auto shrink-0 text-xs tabular-nums text-muted-foreground"
                        >
                          {account.accountNumber}
                        </span>
                      </div>
                    </MultiFilterOption>
                  ))}
                </TransactionMultiFilter>
              ) : null}
              <TransactionMultiFilter
                label={t("filterCategory")}
                icon={Tags}
                displayValue={categoryDisplayValue}
                selectAllLabel={t("filterSelectAll")}
                clearLabel={t("filterClearSelection")}
                onSelectAll={() => onCategoryFilterChange(allCategoryIds)}
                onClear={() => onCategoryFilterChange([])}
              >
                {renderCategoryFilterOptions(null, 0)}
              </TransactionMultiFilter>
              {hasActiveFilters ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-8 shrink-0 px-2 text-xs text-muted-foreground"
                  onClick={handleClearFilters}
                >
                  {t("filterClear")}
                </Button>
              ) : null}
            </div>
          </div>
          {hasActiveFilters || search.trim().length > 0 ? (
            <p className="mt-2 text-xs text-muted-foreground">
              {t("filterScopedToList")}
            </p>
          ) : null}
        </CardHeader>
        <CardContent
          className={cn(
            isFetching &&
              !loading &&
              "opacity-60 transition-opacity duration-200"
          )}
        >
          {loading ? (
            <div className="space-y-3">
              {[1, 2, 3, 4, 5].map((i) => (
                <Skeleton key={i} className="h-10 w-full" />
              ))}
            </div>
          ) : transactions.length === 0 ? (
            <div className="py-12 text-center text-sm text-muted-foreground">
              {search || categoryFilter.length > 0 || accountFilter.length > 0
                ? t("emptyWithFilters")
                : t("emptyNoData")}
            </div>
          ) : (
            <>
              {IS_MOBILE ? (
                // Phone: a stacked list so the category picker and approve stay on screen.
                <ul className="divide-y divide-border/60">
                  {transactions.map((txn) => {
                    const isInflow = isMoneyIn(txn);
                    const directionColor = isInflow
                      ? "var(--status-on-track)"
                      : "var(--status-over)";
                    const categoryKind: Kind = txn.kind === "income" ? "income" : "expense";
                    const categoryName = txn.categoryName
                      ? translateCategoryName(txn.categoryName, tCat)
                      : t("rowUncategorized");
                    const rowTrip = tripInfo[txn.id];
                    return (
                      <li key={txn.id} className="flex flex-col gap-1.5 py-3">
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <div dir="auto" className="break-words font-medium">
                              {txn.description}
                            </div>
                            <div className="text-xs tabular-nums text-muted-foreground">
                              {formatDate(txn.date)}
                              {txn.memo ? ` · ${txn.memo}` : null}
                            </div>
                          </div>
                          <div
                            className="shrink-0 font-medium tabular-nums"
                            style={{ color: directionColor }}
                          >
                            {formatCurrency(txn.chargedAmount, "ILS", locale)}
                            <OriginalAmount amount={txn.originalAmount} currency={txn.originalCurrency} />
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          {renderCategoryControls(txn, categoryKind, categoryName)}
                          {rowTrip?.kind === "member" ? (
                            <Link
                              href={`/trips?trip=${rowTrip.tripId}`}
                              title={tTrips("badge.label", { name: rowTrip.tripName })}
                              className="inline-flex min-h-11 min-w-0 max-w-[160px] items-center gap-1 text-[11px] font-medium text-muted-foreground"
                            >
                              <Plane className="size-3 shrink-0" aria-hidden="true" />
                              <span dir="auto" className="min-w-0 truncate text-start">
                                {rowTrip.tripName}
                              </span>
                            </Link>
                          ) : null}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      {/* Selection only feeds the trip bulk bar, which the phone hides. */}
                      {!IS_MOBILE && (
                        <TableHead className="w-[36px]">
                          <Checkbox
                            checked={allOnPageSelected}
                            indeterminate={someOnPageSelected}
                            onCheckedChange={(checked) => togglePage(checked)}
                            aria-label={tTrips("bulk.selectPage")}
                          />
                        </TableHead>
                      )}
                      <TableHead className="w-[32px]" />
                      <SortableTableHead
                        label={t("headerDate")}
                        field="date"
                        activeField={sortField}
                        activeOrder={sortOrder}
                        onSort={onSortChange}
                        className="w-[100px]"
                        sortAscLabel={t("sortAsc")}
                        sortDescLabel={t("sortDesc")}
                      />
                      <SortableTableHead
                        label={t("headerDescription")}
                        field="description"
                        activeField={sortField}
                        activeOrder={sortOrder}
                        onSort={onSortChange}
                        sortAscLabel={t("sortAsc")}
                        sortDescLabel={t("sortDesc")}
                      />
                      <SortableTableHead
                        label={t("headerCategory")}
                        field="category_name"
                        activeField={sortField}
                        activeOrder={sortOrder}
                        onSort={onSortChange}
                        className="w-[150px]"
                        sortAscLabel={t("sortAsc")}
                        sortDescLabel={t("sortDesc")}
                      />
                      <SortableTableHead
                        label={t("headerAccount")}
                        field="account"
                        activeField={sortField}
                        activeOrder={sortOrder}
                        onSort={onSortChange}
                        className="hidden w-[130px] md:table-cell"
                        sortAscLabel={t("sortAsc")}
                        sortDescLabel={t("sortDesc")}
                      />
                      <SortableTableHead
                        label={t("headerAmount")}
                        field="charged_amount"
                        activeField={sortField}
                        activeOrder={sortOrder}
                        onSort={onSortChange}
                        className="w-[120px]"
                        align="end"
                        sortAscLabel={t("sortAsc")}
                        sortDescLabel={t("sortDesc")}
                      />
                      {!IS_MOBILE && <TableHead className="w-[40px]" />}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {transactions.map((txn) => {
                      const isInflow = isMoneyIn(txn);
                      const directionColor = isInflow
                        ? "var(--status-on-track)"
                        : "var(--status-over)";
                      const categoryKind: Kind =
                        txn.kind === "income" ? "income" : "expense";
                      const categoryName = txn.categoryName
                        ? translateCategoryName(txn.categoryName, tCat)
                        : t("rowUncategorized");
                      const rowTrip = tripInfo[txn.id];
                      const rowSelected = selectedIds.has(txn.id);
                      return (
                        <TableRow
                          key={txn.id}
                          data-state={rowSelected ? "selected" : undefined}
                          className="transition-colors duration-200 hover:bg-muted/50"
                        >
                          {!IS_MOBILE && (
                            <TableCell className="w-[36px]">
                              <Checkbox
                                checked={rowSelected}
                                onCheckedChange={(checked) => toggleRow(txn.id, checked)}
                                aria-label={tTrips("bulk.selectRow")}
                              />
                            </TableCell>
                          )}
                          <TableCell>
                            <div style={{ color: directionColor }}>
                              {isInflow ? (
                                <ArrowUpRight className="h-4 w-4" />
                              ) : (
                                <ArrowDownRight className="h-4 w-4" />
                              )}
                            </div>
                          </TableCell>
                          <TableCell className="text-sm tabular-nums text-muted-foreground">
                            {formatDate(txn.date)}
                          </TableCell>
                          <TableCell>
                            <div className="flex items-center gap-2">
                              <div className="font-medium">{txn.description}</div>
                              {rowTrip?.kind === "member" ? (
                                <Link
                                  href={`/trips?trip=${rowTrip.tripId}`}
                                  title={tTrips("badge.label", { name: rowTrip.tripName })}
                                  className="inline-flex min-w-0 max-w-[160px] items-center gap-1 rounded-full border border-border px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                                >
                                  <Plane className="size-3 shrink-0" aria-hidden="true" />
                                  <span dir="auto" className="min-w-0 truncate text-start">
                                    {rowTrip.tripName}
                                  </span>
                                </Link>
                              ) : null}
                              {txn.needsReview && (
                                <span
                                  className="inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[10px] font-medium"
                                  style={{
                                    backgroundColor:
                                      "color-mix(in oklch, var(--status-heads-up) 18%, transparent)",
                                    color: "var(--status-heads-up)",
                                  }}
                                  title={
                                    txn.aiConfidence != null
                                      ? t("rowReviewTooltipConfidence", { score: txn.aiConfidence })
                                      : t("rowReviewTooltipUnsure")
                                  }
                                >
                                  <HelpCircle className="h-3 w-3" />
                                  {t("rowReview")}
                                  {txn.aiConfidence != null && (
                                    <span className="ms-0.5 tabular-nums">
                                      {txn.aiConfidence}/7
                                    </span>
                                  )}
                                </span>
                              )}
                            </div>
                            {txn.memo && (
                              <div className="text-xs text-muted-foreground">
                                {txn.memo}
                              </div>
                            )}
                            {txn.type === "installments" &&
                              txn.installmentNumber &&
                              txn.installmentTotal && (
                                <div className="text-xs text-muted-foreground">
                                  {t("rowInstallment", {
                                    n: txn.installmentNumber,
                                    total: txn.installmentTotal,
                                  })}
                                </div>
                              )}
                          </TableCell>
                          <TableCell>
                            {renderCategoryControls(txn, categoryKind, categoryName)}
                          </TableCell>
                          <TableCell className="hidden md:table-cell">
                            <TransactionSourceCell
                              provider={txn.provider}
                              accountLabel={txn.accountLabel}
                              accountNumber={txn.accountNumber}
                              showAccountNumber={showAccountNumber}
                            />
                          </TableCell>
                          <TableCell
                            className="text-end font-medium tabular-nums"
                            style={{ color: directionColor }}
                          >
                            {formatCurrency(txn.chargedAmount, "ILS", locale)}
                            <OriginalAmount amount={txn.originalAmount} currency={txn.originalCurrency} />
                          </TableCell>
                          {/* Changing a row's kind is a PC-only write. */}
                          {!IS_MOBILE && (
                            <TableCell className="text-end">
                              <DropdownMenu>
                                <DropdownMenuTrigger
                                  className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
                                  disabled={updatingId === txn.id}
                                  aria-label={t("rowActions")}
                                >
                                  <MoreHorizontal className="h-4 w-4" />
                                </DropdownMenuTrigger>
                                <DropdownMenuContent align="end">
                                  {otherKinds[txn.kind].map((opt) => (
                                    <DropdownMenuItem
                                      key={opt.value}
                                      onClick={() => handleKindChange(txn.id, opt.value)}
                                    >
                                      {opt.label}
                                    </DropdownMenuItem>
                                  ))}
                                  {/* Rules only ever file expense and income rows. */}
                                  {txn.kind !== "transfer" && (
                                    <>
                                      <DropdownMenuSeparator />
                                      <DropdownMenuItem onClick={() => setRuleTxn(txn)}>
                                        <Repeat className="me-2 h-3.5 w-3.5" />
                                        {t("rowAlwaysCategorize")}
                                      </DropdownMenuItem>
                                    </>
                                  )}
                                </DropdownMenuContent>
                              </DropdownMenu>
                            </TableCell>
                          )}
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              )}

              {totalPages > 1 && (
                <div className="flex items-center justify-between pt-4">
                  <span className="text-xs text-muted-foreground">
                    {t("paginationRange", {
                      from: page * PAGE_SIZE + 1,
                      to: Math.min((page + 1) * PAGE_SIZE, total),
                      total,
                    })}
                  </span>
                  <div className="flex gap-1">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => onPageChange(page - 1)}
                      disabled={page === 0}
                    >
                      {t("previous")}
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => onPageChange(page + 1)}
                      disabled={page >= totalPages - 1}
                    >
                      {t("next")}
                    </Button>
                  </div>
                </div>
              )}
            </>
          )}
        </CardContent>
      </Card>
      {!IS_MOBILE && selectedOnPage.length > 0 ? (
        <>
          <div aria-hidden="true" className="h-16" />
          <TripBulkBar
            transactions={selectedOnPage}
            onDone={() => setSelectedIds(new Set())}
          />
        </>
      ) : null}
      {!IS_MOBILE && ruleTxn ? (
        <CreateRuleDialog
          transaction={ruleTxn}
          onClose={() => setRuleTxn(null)}
        />
      ) : null}
      {!IS_MOBILE && tripPrompt ? (
        <TripCategoryPrompt
          transaction={tripPrompt.transaction}
          categoryName={tripPrompt.categoryName}
          suggestions={tripPrompt.suggestions}
          onClose={() => setTripPrompt(null)}
        />
      ) : null}
    </>
  );
}

/** The amount in the currency it was charged in, under the ILS amount. */
function OriginalAmount({ amount, currency }: { amount: number; currency: string }) {
  const foreign = getForeignOriginal(amount, currency);
  if (!foreign) return null;
  return (
    <div className="text-[11px] font-normal text-muted-foreground">
      <span dir="ltr">{formatOriginalAmount(foreign.amount, foreign.currency)}</span>
    </div>
  );
}
