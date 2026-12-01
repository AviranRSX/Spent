"use client";

import { useLocale, useTranslations } from "next-intl";
import { CardShell } from "@/components/home/card-shell";
import { cn } from "@/lib/utils";
import { formatSignedCurrency, formatWholeSpend } from "@/lib/formatters";
import { isolateLtr } from "@/lib/trips/format";
import type { LedgerRole, PropertyLedger } from "@/lib/real-estate/ledger";
import type { Locale } from "@/i18n/routing";

export type TileKey = LedgerRole | "balance";

export interface PropertyTile {
  key: TileKey;
  value: string;
  caption: string;
  tone?: string;
}

const TILE_GRID = "grid grid-cols-2 gap-4 md:gap-5 lg:grid-cols-5 lg:gap-6";

function countRows(ledger: PropertyLedger, role: LedgerRole): number {
  let count = 0;
  for (const month of ledger.months) {
    for (const row of month.rows) if (row.role === role) count += 1;
  }
  return count;
}

/** Average over the months that have any amount for the role, so a gap before the first rent doesn't drag it down. */
function monthlyAverage(ledger: PropertyLedger, role: "mortgage" | "rent"): number | null {
  const months = ledger.months.filter((m) => m.rows.some((row) => row.role === role));
  if (months.length === 0) return null;
  return months.reduce((sum, m) => sum + m[role], 0) / months.length;
}

/** Shared by the page and the printed report, so both show the same figures. */
export function usePropertyTiles(ledger: PropertyLedger): PropertyTile[] {
  const t = useTranslations("realEstate.tiles");
  const locale = useLocale() as Locale;
  const { totals } = ledger;

  const perMonth = (role: "mortgage" | "rent", sign: 1 | -1) => {
    const avg = monthlyAverage(ledger, role);
    return avg == null
      ? t("noneCaption")
      : t("perMonthCaption", { amount: isolateLtr(formatWholeSpend(sign * avg, locale)) });
  };

  // Costs show as positive spend; a net refund shows with a minus.
  return [
    {
      key: "purchase",
      value: formatWholeSpend(-totals.purchase, locale),
      caption: t("purchaseCaption", { count: countRows(ledger, "purchase") }),
    },
    {
      key: "mortgage",
      value: formatWholeSpend(-totals.mortgage, locale),
      caption: perMonth("mortgage", -1),
    },
    {
      key: "rent",
      value: formatWholeSpend(totals.rent, locale),
      caption: perMonth("rent", 1),
    },
    {
      key: "expense",
      value: formatWholeSpend(-totals.expense, locale),
      caption: t("expenseCaption", { count: countRows(ledger, "expense") }),
    },
    {
      key: "balance",
      value: formatSignedCurrency(totals.balance, locale),
      caption: t("balanceCaption"),
      tone:
        Math.round(totals.balance) === 0
          ? undefined
          : totals.balance > 0
            ? "text-[var(--status-on-track)]"
            : "text-[var(--status-over)]",
    },
  ];
}

export function PropertyTiles({ ledger }: { ledger: PropertyLedger }) {
  const t = useTranslations("realEstate.tiles");
  const tiles = usePropertyTiles(ledger);

  return (
    <div className={TILE_GRID}>
      {tiles.map((tile) => (
        <CardShell
          key={tile.key}
          label={t(tile.key)}
          className={cn("p-4 md:p-5", tile.key === "balance" && "col-span-2 lg:col-span-1")}
        >
          <div className="flex flex-1 flex-col gap-2">
            <div
              className={cn(
                "truncate font-serif text-2xl leading-none tracking-tight tabular-nums sm:text-3xl lg:text-2xl xl:text-3xl",
                tile.tone ?? "text-foreground"
              )}
            >
              <span dir="ltr">{tile.value}</span>
            </div>
            <div className="mt-auto text-xs text-muted-foreground">{tile.caption}</div>
          </div>
        </CardShell>
      ))}
    </div>
  );
}
