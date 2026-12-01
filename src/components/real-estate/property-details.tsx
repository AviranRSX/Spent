"use client";

import { useState, type FormEvent } from "react";
import { useMutation } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { toast } from "sonner";
import { Pencil, Plus, X } from "lucide-react";
import { CardShell } from "@/components/home/card-shell";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { updateProperty } from "@/lib/api";
import { formatWholeSpend } from "@/lib/formatters";
import { IS_MOBILE } from "@/lib/platform";
import type { LedgerRow, PropertyLedger } from "@/lib/real-estate/ledger";
import type { Property, PropertyDetail } from "@/lib/real-estate/types";
import type { Locale } from "@/i18n/routing";
import { SourceBadge } from "./property-month-table";
import { formatLedgerDay, useInvalidateRealEstate } from "./use-real-estate";

export function PurchaseCosts({ ledger }: { ledger: PropertyLedger }) {
  const t = useTranslations("realEstate");
  const locale = useLocale() as Locale;
  const rows: LedgerRow[] = ledger.months
    .flatMap((m) => m.rows)
    .filter((row) => row.role === "purchase")
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  return (
    <CardShell label={t("purchase.title")}>
      {rows.length === 0 ? (
        <p className="py-6 text-center text-sm text-muted-foreground">{t("purchase.empty")}</p>
      ) : (
        <>
          <ul className="divide-y divide-border/60">
            {rows.map((row) => (
              <li key={`${row.source}-${row.id}`} className="flex items-center gap-3 py-2.5">
                <div className="min-w-0 flex-1">
                  <div
                    dir="auto"
                    className={row.description ? "truncate text-sm" : "truncate text-sm text-muted-foreground"}
                  >
                    {row.description ?? t("table.noDescription")}
                  </div>
                  <div className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
                    <span className="tabular-nums">{formatLedgerDay(row.date)}</span>
                    <SourceBadge source={row.source} />
                  </div>
                </div>
                <span className="shrink-0 text-sm font-medium tabular-nums">
                  <span dir="ltr">{formatWholeSpend(-row.amount, locale)}</span>
                </span>
              </li>
            ))}
          </ul>
          <div className="mt-1 flex items-center justify-between gap-3 border-t border-border pt-3 text-sm font-semibold">
            <span>{t("purchase.total")}</span>
            <span className="tabular-nums">
              <span dir="ltr">{formatWholeSpend(-ledger.totals.purchase, locale)}</span>
            </span>
          </div>
        </>
      )}
    </CardShell>
  );
}

export function PropertyDetails({ property }: { property: Property }) {
  const t = useTranslations("realEstate.details");
  const [editing, setEditing] = useState(false);
  const details = property.details;

  return (
    <CardShell
      label={t("title")}
      action={
        IS_MOBILE ? undefined : (
          <Button variant="ghost" size="xs" onClick={() => setEditing(true)} className="gap-1.5">
            <Pencil className="size-3" aria-hidden="true" />
            {t("edit")}
          </Button>
        )
      }
    >
      {details.length === 0 ? (
        <div className="py-6 text-center">
          <p className="text-sm text-muted-foreground">{t("empty")}</p>
          {!IS_MOBILE ? (
            <p className="mx-auto mt-1 max-w-xs text-xs text-muted-foreground">{t("emptyHint")}</p>
          ) : null}
        </div>
      ) : (
        <dl className="divide-y divide-border/60">
          {details.map((detail, index) => (
            <div key={index} className="flex items-baseline justify-between gap-4 py-2.5">
              <dt dir="auto" className="shrink-0 text-sm text-muted-foreground">
                {detail.label}
              </dt>
              <dd dir="auto" className="min-w-0 break-words text-end text-sm font-medium">
                {detail.value}
              </dd>
            </div>
          ))}
        </dl>
      )}
      {editing ? <DetailsDialog initial={details} onClose={() => setEditing(false)} /> : null}
    </CardShell>
  );
}

type DraftLine = PropertyDetail & { key: number };

function DetailsDialog({ initial, onClose }: { initial: PropertyDetail[]; onClose: () => void }) {
  const t = useTranslations("realEstate");
  const invalidate = useInvalidateRealEstate();
  const [nextKey, setNextKey] = useState(initial.length + 1);
  const [lines, setLines] = useState<DraftLine[]>(() =>
    initial.length > 0
      ? initial.map((d, i) => ({ ...d, key: i }))
      : [{ label: "", value: "", key: 0 }]
  );

  const mutation = useMutation({
    mutationFn: (details: PropertyDetail[]) => updateProperty({ details }),
    onSuccess: () => {
      invalidate();
      toast.success(t("details.savedToast"));
      onClose();
    },
    onError: () => toast.error(t("errorToast")),
  });

  const update = (key: number, patch: Partial<PropertyDetail>) =>
    setLines((prev) => prev.map((line) => (line.key === key ? { ...line, ...patch } : line)));
  const addLine = () => {
    setLines((prev) => [...prev, { label: "", value: "", key: nextKey }]);
    setNextKey((k) => k + 1);
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    mutation.mutate(
      lines
        .map(({ label, value }) => ({ label: label.trim(), value: value.trim() }))
        .filter((line) => line.label !== "")
    );
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="sm:max-w-lg">
        <form onSubmit={handleSubmit} className="space-y-5" noValidate>
          <DialogHeader>
            <DialogTitle className="font-serif text-2xl tracking-tight">
              {t("details.dialogTitle")}
            </DialogTitle>
            <DialogDescription>{t("details.dialogBody")}</DialogDescription>
          </DialogHeader>

          <div className="max-h-[50vh] space-y-2 overflow-y-auto">
            <div className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)_2rem] gap-2 text-xs font-medium text-muted-foreground">
              <span>{t("details.label")}</span>
              <span>{t("details.value")}</span>
            </div>
            {lines.map((line) => (
              <div key={line.key} className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)_2rem] items-center gap-2">
                <Input
                  dir="auto"
                  value={line.label}
                  onChange={(e) => update(line.key, { label: e.target.value })}
                  placeholder={t("details.labelPlaceholder")}
                  aria-label={t("details.label")}
                  maxLength={80}
                />
                <Input
                  dir="auto"
                  value={line.value}
                  onChange={(e) => update(line.key, { value: e.target.value })}
                  placeholder={t("details.valuePlaceholder")}
                  aria-label={t("details.value")}
                  maxLength={300}
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="text-muted-foreground"
                  onClick={() => setLines((prev) => prev.filter((l) => l.key !== line.key))}
                  aria-label={t("details.removeLine")}
                  title={t("details.removeLine")}
                >
                  <X className="size-4" aria-hidden="true" />
                </Button>
              </div>
            ))}
          </div>

          <Button type="button" variant="outline" size="sm" onClick={addLine} className="gap-1.5">
            <Plus className="size-3.5" aria-hidden="true" />
            {t("details.addLine")}
          </Button>

          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              {t("form.cancel")}
            </Button>
            <Button type="submit" disabled={mutation.isPending}>
              {mutation.isPending ? t("form.saving") : t("form.save")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
