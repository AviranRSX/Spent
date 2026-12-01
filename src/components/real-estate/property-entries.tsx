"use client";

import { useState, type FormEvent } from "react";
import { useMutation } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { toast } from "sonner";
import { Pencil, Plus, Trash2 } from "lucide-react";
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
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { addPropertyEntry, deletePropertyEntry, updatePropertyEntry } from "@/lib/api";
import { cn } from "@/lib/utils";
import { IS_MOBILE } from "@/lib/platform";
import { parseEntryInput } from "@/lib/real-estate/validation";
import type { LedgerRole, LedgerRow, PropertyLedger } from "@/lib/real-estate/ledger";
import type { PropertyEntryInput } from "@/lib/real-estate/types";
import type { Locale } from "@/i18n/routing";
import { formatLedgerDay, formatSignedExact, useInvalidateRealEstate } from "./use-real-estate";

const ROLES: LedgerRole[] = ["purchase", "mortgage", "rent", "expense"];
const RECENT_ENTRIES = 8;

type Direction = "in" | "out";

/** Rent comes in; everything else normally goes out. */
function defaultDirection(role: LedgerRole): Direction {
  return role === "rent" ? "in" : "out";
}

function localToday(): string {
  const now = new Date();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${m}-${d}`;
}

export function PropertyEntries({ ledger }: { ledger: PropertyLedger }) {
  const t = useTranslations("realEstate");
  const locale = useLocale() as Locale;
  const invalidate = useInvalidateRealEstate();
  const [dialog, setDialog] = useState<{ entry: LedgerRow | null } | null>(null);
  const [deleting, setDeleting] = useState<LedgerRow | null>(null);
  const [showAll, setShowAll] = useState(false);

  const entries = ledger.months
    .flatMap((m) => m.rows)
    .filter((row) => row.source === "manual")
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.id - a.id));
  const visible = showAll ? entries : entries.slice(0, RECENT_ENTRIES);

  const deleteMutation = useMutation({
    mutationFn: (id: number) => deletePropertyEntry(id),
    onSuccess: () => {
      invalidate();
      setDeleting(null);
      toast.success(t("entries.deletedToast"));
    },
    onError: () => toast.error(t("errorToast")),
  });

  return (
    <CardShell
      label={t("entries.title")}
      action={
        IS_MOBILE ? undefined : (
          <Button size="xs" onClick={() => setDialog({ entry: null })} className="gap-1.5">
            <Plus className="size-3" aria-hidden="true" />
            {t("entries.add")}
          </Button>
        )
      }
    >
      <p className="-mt-2 mb-3 text-xs text-muted-foreground">{t("entries.hint")}</p>
      {entries.length === 0 ? (
        <p className="py-6 text-center text-sm text-muted-foreground">{t("entries.empty")}</p>
      ) : (
        <ul className="divide-y divide-border/60">
          {visible.map((row) => (
            // Below md the amount and actions drop to their own line, so the
            // description keeps the full width.
            <li
              key={row.id}
              className="flex flex-col gap-1 py-2.5 md:flex-row md:items-center md:gap-3"
            >
              <span className="hidden w-24 shrink-0 text-xs tabular-nums text-muted-foreground md:block">
                {formatLedgerDay(row.date)}
              </span>
              <div className="min-w-0 md:flex-1">
                <div
                  dir="auto"
                  className={cn("w-fit max-w-full truncate text-sm", !row.description && "text-muted-foreground")}
                >
                  {row.description ?? t("table.noDescription")}
                </div>
                <div className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
                  <span className="tabular-nums md:hidden">{formatLedgerDay(row.date)}</span>
                  <span className="md:hidden" aria-hidden="true">·</span>
                  <span>{t(`roles.${row.role}`)}</span>
                </div>
              </div>
              <div className="flex items-center justify-between gap-2 md:shrink-0 md:justify-end md:gap-3">
                <span className="shrink-0 text-sm font-medium tabular-nums">
                  <span dir="ltr">{formatSignedExact(row.amount, locale)}</span>
                </span>
                {!IS_MOBILE ? (
                  <div className="-me-2 flex shrink-0 items-center md:me-0">
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="text-muted-foreground"
                      onClick={() => setDialog({ entry: row })}
                      aria-label={t("entries.edit")}
                      title={t("entries.edit")}
                    >
                      <Pencil className="size-3.5" aria-hidden="true" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="text-muted-foreground hover:text-destructive"
                      onClick={() => setDeleting(row)}
                      aria-label={t("entries.delete")}
                      title={t("entries.delete")}
                    >
                      <Trash2 className="size-3.5" aria-hidden="true" />
                    </Button>
                  </div>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}
      {entries.length > RECENT_ENTRIES ? (
        <div className="mt-3">
          <button
            type="button"
            onClick={() => setShowAll((v) => !v)}
            className={cn(
              "text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline",
              IS_MOBILE && "min-h-11"
            )}
          >
            {showAll ? t("entries.showRecent") : t("entries.showAll", { count: entries.length })}
          </button>
        </div>
      ) : null}

      {!IS_MOBILE && dialog ? (
        <EntryDialog entry={dialog.entry} onClose={() => setDialog(null)} />
      ) : null}

      {!IS_MOBILE && deleting ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setDeleting(null);
          }}
        >
          <DialogContent className="sm:max-w-sm">
            <DialogHeader>
              <DialogTitle className="font-serif text-2xl tracking-tight">
                {t("entries.deleteDialog.title")}
              </DialogTitle>
              <DialogDescription>{t("entries.deleteDialog.body")}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="ghost" onClick={() => setDeleting(null)}>
                {t("entries.deleteDialog.cancel")}
              </Button>
              <Button
                variant="destructive"
                onClick={() => deleteMutation.mutate(deleting.id)}
                disabled={deleteMutation.isPending}
              >
                {deleteMutation.isPending
                  ? t("entries.deleteDialog.deleting")
                  : t("entries.deleteDialog.confirm")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </CardShell>
  );
}

function EntryDialog({ entry, onClose }: { entry: LedgerRow | null; onClose: () => void }) {
  const t = useTranslations("realEstate");
  const invalidate = useInvalidateRealEstate();
  const [date, setDate] = useState(entry?.date.slice(0, 10) ?? localToday());
  const [role, setRole] = useState<LedgerRole>(entry?.role ?? "mortgage");
  const [direction, setDirection] = useState<Direction>(
    entry ? (entry.amount > 0 ? "in" : "out") : "out"
  );
  const [amount, setAmount] = useState(entry ? String(Math.abs(entry.amount)) : "");
  const [description, setDescription] = useState(entry?.description ?? "");
  const [error, setError] = useState<"invalid_date" | "invalid_amount" | null>(null);

  const mutation = useMutation({
    // A PATCH replaces the whole entry, so every field is always sent.
    mutationFn: (input: PropertyEntryInput) =>
      entry ? updatePropertyEntry(entry.id, input) : addPropertyEntry(input),
    onSuccess: () => {
      invalidate();
      toast.success(t("entries.savedToast"));
      onClose();
    },
    onError: () => toast.error(t("errorToast")),
  });

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const magnitude = Number(amount.replace(/[,\s₪]/g, ""));
    // Rounded to agorot first, so an amount that rounds to zero is rejected.
    const cents = Math.round(Math.abs(magnitude) * 100) / 100;
    const signed = Number.isFinite(cents) ? cents * (direction === "in" ? 1 : -1) : NaN;
    const parsed = parseEntryInput({ date, type: role, amount: signed, description });
    if (!parsed.ok) {
      setError(parsed.error === "invalid_date" ? "invalid_date" : "invalid_amount");
      return;
    }
    setError(null);
    mutation.mutate(parsed.value);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="sm:max-w-md">
        <form onSubmit={handleSubmit} className="space-y-5" noValidate>
          <DialogHeader>
            <DialogTitle className="font-serif text-2xl tracking-tight">
              {entry ? t("entries.form.titleEdit") : t("entries.form.titleNew")}
            </DialogTitle>
            <DialogDescription>{t("entries.form.body")}</DialogDescription>
          </DialogHeader>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="entry-date">{t("entries.form.date")}</Label>
              <Input
                id="entry-date"
                type="date"
                value={date}
                onChange={(e) => setDate(e.target.value)}
                aria-invalid={error === "invalid_date" || undefined}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="entry-type">{t("entries.form.type")}</Label>
              <Select
                value={role}
                onValueChange={(value) => {
                  if (!value) return;
                  const next = value as LedgerRole;
                  setRole(next);
                  setDirection(defaultDirection(next));
                }}
              >
                <SelectTrigger id="entry-type" className="w-full">
                  <SelectValue>{(value: string) => t(`roles.${value as LedgerRole}`)}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {ROLES.map((r) => (
                    <SelectItem key={r} value={r}>
                      {t(`roles.${r}`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <span className="text-sm font-medium leading-none" id="entry-direction-label">
                {t("entries.form.direction")}
              </span>
              <div
                role="radiogroup"
                aria-labelledby="entry-direction-label"
                className="grid h-8 grid-cols-2 rounded-lg border border-input p-0.5"
              >
                {(["out", "in"] as const).map((d) => (
                  <button
                    key={d}
                    type="button"
                    role="radio"
                    aria-checked={direction === d}
                    onClick={() => setDirection(d)}
                    className={cn(
                      "rounded-md text-xs font-medium transition-colors",
                      direction === d
                        ? d === "in"
                          ? "bg-[var(--status-on-track)]/15 text-[var(--status-on-track)]"
                          : "bg-[var(--status-over)]/12 text-[var(--status-over)]"
                        : "text-muted-foreground hover:text-foreground"
                    )}
                  >
                    {d === "in" ? t("entries.form.moneyIn") : t("entries.form.moneyOut")}
                  </button>
                ))}
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="entry-amount">{t("entries.form.amount")}</Label>
              <div className="relative" dir="ltr">
                <span className="pointer-events-none absolute inset-y-0 left-2.5 flex items-center text-sm text-muted-foreground">
                  ₪
                </span>
                <Input
                  id="entry-amount"
                  inputMode="decimal"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  placeholder="0"
                  className="pl-6 tabular-nums"
                  aria-invalid={error === "invalid_amount" || undefined}
                />
              </div>
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="entry-description">{t("entries.form.description")}</Label>
            <Input
              id="entry-description"
              dir="auto"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder={t("entries.form.descriptionPlaceholder")}
              maxLength={200}
            />
          </div>

          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {t(`entries.form.errors.${error}`)}
            </p>
          ) : null}

          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              {t("entries.form.cancel")}
            </Button>
            <Button type="submit" disabled={mutation.isPending}>
              {mutation.isPending ? t("entries.form.saving") : t("entries.form.save")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
