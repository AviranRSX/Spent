"use client";

import { useCallback } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { formatCurrency, formatMonthKey } from "@/lib/formatters";
import type { Locale } from "@/i18n/routing";

export const REAL_ESTATE_KEY = ["real-estate"] as const;

/** Creating a property also adds its categories, so those lists refresh too. */
export function useInvalidateRealEstate(): () => void {
  const queryClient = useQueryClient();
  return useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: [...REAL_ESTATE_KEY] });
    void queryClient.invalidateQueries({ queryKey: ["categories"] });
  }, [queryClient]);
}

/** Exact signed amount for a single row: "+₪6,000.00", "−₪7,000.00". */
export function formatSignedExact(amount: number, locale: Locale): string {
  const rounded = Math.round(amount * 100) / 100;
  if (rounded === 0) return formatCurrency(0, "ILS", locale);
  return `${rounded > 0 ? "+" : "−"}${formatCurrency(rounded, "ILS", locale)}`;
}

/**
 * Transactions has no single-row view, so a bank row links to its day across
 * every source and kind, where it is easy to spot.
 */
export function transactionDayHref(date: string): string {
  const day = date.slice(0, 10);
  const params = new URLSearchParams({ from: day, to: day, source: "all", kind: "all" });
  return `/transactions?${params.toString()}`;
}

/**
 * Every month label on the page goes through here, so the table, chart,
 * tooltip and header agree ("Sept 2026" everywhere, never "Sep" in one place).
 */
export function formatLedgerMonth(month: string, locale: Locale): string {
  return formatMonthKey(month, locale, "short");
}

/** Row dates are numeric (DD/MM/YYYY), as in the Transactions table. */
export function formatLedgerDay(date: string): string {
  const [y, m, d] = date.slice(0, 10).split("-");
  return `${d}/${m}/${y}`;
}
