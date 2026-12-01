"use client";

import { useState } from "react";
import Link from "next/link";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { toast } from "sonner";
import {
  AlertTriangle,
  CalendarClock,
  CircleHelp,
  Flag,
  Plane,
  type LucideIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { dismissRuleEnd, extendRule } from "@/lib/api";
import { formatDate, formatSpend } from "@/lib/formatters";
import { translateCategoryName } from "@/lib/i18n-data";
import type { Locale } from "@/i18n/routing";
import { CardShell } from "./card-shell";
import { IS_MOBILE } from "@/lib/platform";
import {
  buildNeedsAttentionRows,
  type NeedsAttentionRowId,
} from "@/lib/home-needs-attention";
import type { EndingRule, HomeNeedsAttention } from "@/lib/types";

const ROW_META: Record<NeedsAttentionRowId, { icon: LucideIcon; labelKey: string }> = {
  uncategorized: { icon: CircleHelp, labelKey: "needsAttentionUncategorized" },
  lowConfidence: { icon: AlertTriangle, labelKey: "needsAttentionLowConfidence" },
  flagged: { icon: Flag, labelKey: "needsAttentionFlagged" },
  needsTrip: { icon: Plane, labelKey: "needsAttentionNeedsTrip" },
};

interface Props {
  data: HomeNeedsAttention;
  /** "YYYY-MM"; row links open /transactions for this month. */
  month: string;
}

export function NeedsAttentionCard({ data, month }: Props) {
  const t = useTranslations("home");
  const rows = buildNeedsAttentionRows(data, month);
  const endingRules = data.endingRules ?? [];
  const total = rows.reduce((sum, row) => sum + row.count, 0) + endingRules.length;

  if (total === 0) {
    return (
      <CardShell label={t("needsAttention")}>
        <div className="flex flex-1 items-center justify-center gap-2 py-6 text-sm text-muted-foreground">
          <span className="inline-block h-1.5 w-1.5 rounded-full bg-[var(--status-on-track)]" />
          {t("allClear")}
        </div>
      </CardShell>
    );
  }

  return (
    <CardShell label={t("needsAttention")}>
      <ul className="flex flex-1 flex-col gap-2">
        {rows.map((row) => {
          const meta = ROW_META[row.id];
          return (
            <Row
              key={row.id}
              icon={<meta.icon className="h-4 w-4" />}
              label={t(meta.labelKey)}
              count={row.count}
              href={row.href}
            />
          );
        })}
        {endingRules.map((rule) => (
          <EndingRuleRow key={rule.id} rule={rule} />
        ))}
      </ul>
    </CardShell>
  );
}

function Row({
  icon,
  label,
  count,
  href,
}: {
  icon: React.ReactNode;
  label: string;
  count: number;
  href: string;
}) {
  if (count === 0) {
    return (
      <li className="flex items-center justify-between rounded-xl px-3 py-2 text-sm text-muted-foreground">
        <span className="flex items-center gap-2.5">
          <span className="text-muted-foreground/60">{icon}</span>
          {label}
        </span>
        <span className="text-xs tabular-nums">0</span>
      </li>
    );
  }
  return (
    <li>
      <Link
        href={href}
        className={`group flex items-center justify-between rounded-xl px-3 py-2 text-sm transition-colors hover:bg-accent/50${IS_MOBILE ? " min-h-11" : ""}`}
      >
        <span className="flex items-center gap-2.5">
          <span className="text-foreground/80">{icon}</span>
          {label}
        </span>
        <span className="rounded-full bg-foreground/10 px-2 py-0.5 text-xs font-medium tabular-nums group-hover:bg-foreground/15">
          {count}
        </span>
      </Link>
    </li>
  );
}

/** One year after the current end date, as the default for Extend. */
function nextYear(isoDate: string): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  const next = new Date(Date.UTC(y + 1, m - 1, d));
  return next.toISOString().slice(0, 10);
}

function EndingRuleRow({ rule }: { rule: EndingRule }) {
  const t = useTranslations("rules");
  const tCat = useTranslations("categoriesSeeded");
  const locale = useLocale() as Locale;
  const queryClient = useQueryClient();
  const [extending, setExtending] = useState(false);
  const [until, setUntil] = useState(() => nextYear(rule.validUntil));

  const onDone = () => {
    queryClient.invalidateQueries({ queryKey: ["home"] });
    queryClient.invalidateQueries({ queryKey: ["real-estate"] });
    queryClient.invalidateQueries({ queryKey: ["rules"] });
  };
  const extend = useMutation({
    mutationFn: () => extendRule(rule.id, until),
    onSuccess: () => {
      toast.success(t("extendedToast", { date: formatDate(until) }));
      onDone();
    },
    onError: () => toast.error(t("errorToast")),
  });
  const dismiss = useMutation({
    mutationFn: () => dismissRuleEnd(rule.id),
    onSuccess: () => {
      toast.success(t("letEndToast"));
      onDone();
    },
    onError: () => toast.error(t("errorToast")),
  });
  const busy = extend.isPending || dismiss.isPending;

  return (
    <li className="rounded-xl px-3 py-2 text-sm">
      <div className="flex items-start gap-2.5">
        <CalendarClock className="mt-0.5 h-4 w-4 shrink-0 text-foreground/80" />
        <p className="min-w-0 flex-1 leading-snug">
          {t.rich("endingItem", {
            description: () => (
              <span dir="auto" className="font-medium">
                {rule.description}
              </span>
            ),
            amount: () => (
              <span dir="ltr" className="tabular-nums">
                {formatSpend(rule.amount, locale)}
              </span>
            ),
            category: translateCategoryName(rule.categoryName, tCat),
            date: formatDate(rule.validUntil),
          })}
        </p>
      </div>
      {/* Rules are a PC-only write: the phone shows the reminder without actions. */}
      {!IS_MOBILE &&
        (extending ? (
          <form
            className="mt-2 flex flex-wrap items-center gap-2 ps-6"
            onSubmit={(e) => {
              e.preventDefault();
              if (until > rule.validUntil) extend.mutate();
            }}
          >
            <Input
              type="date"
              value={until}
              min={rule.validUntil}
              onChange={(e) => setUntil(e.target.value)}
              aria-label={t("newEndDate")}
              className="h-8 w-auto"
            />
            <Button type="submit" size="sm" disabled={busy || !(until > rule.validUntil)}>
              {t("save")}
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setExtending(false)}>
              {t("cancel")}
            </Button>
          </form>
        ) : (
          <div className="mt-2 flex flex-wrap gap-2 ps-6">
            <Button size="sm" variant="outline" disabled={busy} onClick={() => setExtending(true)}>
              {t("extend")}
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => dismiss.mutate()}>
              {t("letItEnd")}
            </Button>
          </div>
        ))}
    </li>
  );
}
