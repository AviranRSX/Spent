"use client";

import { useId, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { toast } from "sonner";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useInvalidateTrips } from "@/components/trips/use-trip-actions";
import { createRule, getCategories, previewRule } from "@/lib/api";
import { pickerCategories } from "@/lib/category-kind";
import { crossKindHeading } from "@/components/transactions/cross-kind-menu-items";
import { formatSpend } from "@/lib/formatters";
import { translateCategoryName } from "@/lib/i18n-data";
import type { Locale } from "@/i18n/routing";
import type { Category, TransactionWithCategory } from "@/lib/types";

interface CreateRuleDialogProps {
  transaction: TransactionWithCategory;
  onClose: () => void;
}

/** Leaves only: parents never hold transactions. */
function leaves(categories: Category[]): Category[] {
  const parentIds = new Set(
    categories.map((c) => c.parentId).filter((id): id is number => id != null)
  );
  return categories.filter((c) => !parentIds.has(c.id));
}

export function CreateRuleDialog({ transaction, onClose }: CreateRuleDialogProps) {
  const t = useTranslations("rules");
  const tTx = useTranslations("transactions");
  const tCat = useTranslations("categoriesSeeded");
  const locale = useLocale() as Locale;
  const queryClient = useQueryClient();
  const invalidateTrips = useInvalidateTrips();
  const fieldId = useId();

  const rowKind: "expense" | "income" =
    transaction.kind === "income" ? "income" : "expense";
  const otherKind = rowKind === "income" ? "expense" : "income";

  // Same keys as the transactions table, so the lists come from cache.
  const sameQuery = useQuery({
    queryKey: ["categories", rowKind],
    queryFn: () => getCategories(rowKind),
  });
  const otherQuery = useQuery({
    queryKey: ["categories", otherKind],
    queryFn: () => getCategories(otherKind),
  });
  const groups = useMemo(
    () =>
      pickerCategories(
        rowKind,
        leaves(sameQuery.data ?? []),
        otherQuery.data ?? [],
        transaction.naturalKind
      ),
    [rowKind, sameQuery.data, otherQuery.data, transaction.naturalKind]
  );
  const allOptions = useMemo(() => [...groups.same, ...groups.crossKind], [groups]);

  const [categoryId, setCategoryId] = useState<string>(
    transaction.categoryId != null ? String(transaction.categoryId) : ""
  );
  const [validFrom, setValidFrom] = useState("");
  const [validUntil, setValidUntil] = useState("");
  const [applyToPast, setApplyToPast] = useState(true);

  const rangeInvalid = validFrom !== "" && validUntil !== "" && validUntil < validFrom;

  const preview = useQuery({
    queryKey: ["rule-preview", transaction.id, validFrom, validUntil],
    queryFn: () =>
      previewRule({
        transactionId: transaction.id,
        validFrom: validFrom || null,
        validUntil: validUntil || null,
      }),
    enabled: !rangeInvalid,
  });
  const matchCount = preview.data?.matchCount ?? 0;

  const mutation = useMutation({
    mutationFn: () =>
      createRule({
        transactionId: transaction.id,
        categoryId: Number(categoryId),
        validFrom: validFrom || null,
        validUntil: validUntil || null,
        applyToPast: applyToPast && matchCount > 0,
      }),
    onSuccess: ({ applied }) => {
      queryClient.invalidateQueries({ queryKey: ["transactions"] });
      queryClient.invalidateQueries({ queryKey: ["summary"] });
      queryClient.invalidateQueries({ queryKey: ["transactions-summary"] });
      queryClient.invalidateQueries({ queryKey: ["home"] });
      queryClient.invalidateQueries({ queryKey: ["real-estate"] });
      queryClient.invalidateQueries({ queryKey: ["rules"] });
      invalidateTrips();
      toast.success(t("createdToast", { count: applied }));
      onClose();
    },
    onError: () => toast.error(t("errorToast")),
  });

  const categoryLabel = (value: string) => {
    const cat = allOptions.find((c) => String(c.id) === value);
    return cat ? translateCategoryName(cat.name, tCat) : t("categoryPlaceholder");
  };

  const renderItem = (cat: Category) => (
    <SelectItem key={cat.id} value={String(cat.id)}>
      <span
        className="size-2 shrink-0 rounded-full"
        style={{ backgroundColor: cat.color }}
        aria-hidden="true"
      />
      {translateCategoryName(cat.name, tCat)}
    </SelectItem>
  );

  const canSave = categoryId !== "" && !rangeInvalid && !mutation.isPending;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("dialogTitle")}</DialogTitle>
          <DialogDescription>
            {t("dialogDescription", {
              amount: formatSpend(transaction.chargedAmount, locale),
            })}
          </DialogDescription>
        </DialogHeader>

        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (canSave) mutation.mutate();
          }}
        >
          <div className="rounded-xl bg-muted/50 px-3 py-2 text-sm">
            <div dir="auto" className="break-words text-start font-medium">
              {transaction.description}
            </div>
            <div className="text-xs tabular-nums text-muted-foreground">
              <span dir="ltr">{formatSpend(transaction.chargedAmount, locale)}</span>
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`${fieldId}-category`}>{t("category")}</Label>
            <Select
              value={categoryId}
              onValueChange={(value) => setCategoryId(value ?? "")}
            >
              <SelectTrigger id={`${fieldId}-category`} className="w-full">
                <SelectValue>{(value: string) => categoryLabel(value)}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>{groups.same.map(renderItem)}</SelectGroup>
                {groups.crossKind.length > 0 ? (
                  <>
                    <SelectSeparator />
                    <SelectGroup>
                      <SelectLabel>
                        {crossKindHeading(rowKind, groups.moveBack, tTx)}
                      </SelectLabel>
                      {groups.crossKind.map(renderItem)}
                    </SelectGroup>
                  </>
                ) : null}
              </SelectContent>
            </Select>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor={`${fieldId}-from`}>{t("validFrom")}</Label>
              <Input
                id={`${fieldId}-from`}
                type="date"
                value={validFrom}
                max={validUntil || undefined}
                onChange={(e) => setValidFrom(e.target.value)}
              />
              <p className="text-xs text-muted-foreground">{t("validFromHint")}</p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`${fieldId}-until`}>{t("validUntil")}</Label>
              <Input
                id={`${fieldId}-until`}
                type="date"
                value={validUntil}
                min={validFrom || undefined}
                onChange={(e) => setValidUntil(e.target.value)}
              />
              <p className="text-xs text-muted-foreground">{t("validUntilHint")}</p>
            </div>
          </div>

          {rangeInvalid ? (
            <p role="alert" className="text-sm text-destructive">
              {t("invalidRange")}
            </p>
          ) : (
            <label className="flex items-center gap-2.5 text-sm">
              <Checkbox
                checked={applyToPast && matchCount > 0}
                disabled={matchCount === 0}
                onCheckedChange={(checked) => setApplyToPast(checked)}
              />
              <span className={matchCount === 0 ? "text-muted-foreground" : undefined}>
                {t("applyToPast", { count: matchCount })}
              </span>
            </label>
          )}

          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              {t("cancel")}
            </Button>
            <Button type="submit" disabled={!canSave}>
              {mutation.isPending ? t("saving") : t("create")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
