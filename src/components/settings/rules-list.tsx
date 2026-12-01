"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { toast } from "sonner";
import { ArrowRight, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { deleteRule, extendRule, getRules } from "@/lib/api";
import type { CategorizationRuleView } from "@/lib/categorization-rules";
import { formatDate, formatSpend } from "@/lib/formatters";
import { translateCategoryName } from "@/lib/i18n-data";
import type { Locale } from "@/i18n/routing";

export function RulesList() {
  const t = useTranslations("rules");
  const { data: rules } = useQuery({ queryKey: ["rules"], queryFn: getRules });

  return (
    <section className="space-y-3 pt-2">
      <div>
        <h3 className="text-sm font-semibold">{t("listTitle")}</h3>
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
          {t("listDescription")}
        </p>
      </div>
      {!rules ? null : rules.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-border bg-card p-6 text-center text-sm text-muted-foreground">
          {t("listEmpty")}
        </div>
      ) : (
        <ul className="divide-y divide-border overflow-hidden rounded-2xl border border-border bg-card">
          {rules.map((rule) => (
            <RuleRow key={rule.id} rule={rule} />
          ))}
        </ul>
      )}
    </section>
  );
}

function RuleRow({ rule }: { rule: CategorizationRuleView }) {
  const t = useTranslations("rules");
  const tCat = useTranslations("categoriesSeeded");
  const locale = useLocale() as Locale;
  const queryClient = useQueryClient();
  const [extending, setExtending] = useState(false);
  const [until, setUntil] = useState(rule.validUntil ?? "");
  const [confirmDelete, setConfirmDelete] = useState(false);

  const onDone = () => {
    queryClient.invalidateQueries({ queryKey: ["rules"] });
    queryClient.invalidateQueries({ queryKey: ["home"] });
    queryClient.invalidateQueries({ queryKey: ["real-estate"] });
  };
  const extend = useMutation({
    mutationFn: () => extendRule(rule.id, until),
    onSuccess: () => {
      toast.success(t("extendedToast", { date: formatDate(until) }));
      setExtending(false);
      onDone();
    },
    onError: () => toast.error(t("errorToast")),
  });
  const remove = useMutation({
    mutationFn: () => deleteRule(rule.id),
    onSuccess: () => {
      toast.success(t("deletedToast"));
      setConfirmDelete(false);
      onDone();
    },
    onError: () => toast.error(t("errorToast")),
  });

  const dates =
    rule.validFrom && rule.validUntil
      ? t("datesBetween", { from: formatDate(rule.validFrom), until: formatDate(rule.validUntil) })
      : rule.validFrom
        ? t("datesFrom", { from: formatDate(rule.validFrom) })
        : rule.validUntil
          ? t("datesUntil", { until: formatDate(rule.validUntil) })
          : t("datesAny");
  const untilValid = until !== "" && (!rule.validFrom || until >= rule.validFrom);

  return (
    <li className="space-y-2 px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
            <span dir="auto" className="break-words text-start font-medium">
              {rule.description}
            </span>
            <span dir="ltr" className="tabular-nums text-muted-foreground">
              {formatSpend(rule.amount, locale)}
            </span>
            <ArrowRight className="h-3.5 w-3.5 text-muted-foreground rtl:rotate-180" aria-hidden="true" />
            <span className="font-medium">
              {translateCategoryName(rule.categoryName, tCat)}
            </span>
            {rule.endingSoon ? (
              <span
                className="rounded-full px-2 py-0.5 text-[10px] font-medium"
                style={{
                  backgroundColor:
                    "color-mix(in oklch, var(--status-heads-up) 18%, transparent)",
                  color: "var(--status-heads-up)",
                }}
              >
                {t("endingSoon")}
              </span>
            ) : null}
          </div>
          <div className="mt-0.5 text-xs tabular-nums text-muted-foreground">{dates}</div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button size="sm" variant="outline" onClick={() => setExtending((v) => !v)}>
            {t("extend")}
          </Button>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={t("delete")}
            title={t("delete")}
            onClick={() => setConfirmDelete(true)}
          >
            <Trash2 className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>

      {extending ? (
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (untilValid) extend.mutate();
          }}
        >
          <Input
            type="date"
            value={until}
            min={rule.validFrom ?? undefined}
            onChange={(e) => setUntil(e.target.value)}
            aria-label={t("newEndDate")}
            className="h-8 w-auto"
          />
          <Button type="submit" size="sm" disabled={!untilValid || extend.isPending}>
            {t("save")}
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => setExtending(false)}>
            {t("cancel")}
          </Button>
        </form>
      ) : null}

      <Dialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>{t("deleteTitle")}</DialogTitle>
            <DialogDescription>{t("deleteDescription")}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setConfirmDelete(false)}>
              {t("cancel")}
            </Button>
            <Button
              variant="destructive"
              disabled={remove.isPending}
              onClick={() => remove.mutate()}
            >
              {t("delete")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </li>
  );
}
