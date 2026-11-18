"use client";

import { useEffect, type ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Printer } from "lucide-react";
import { Button } from "@/components/ui/button";
import { buildReportDocumentTitle } from "@/lib/reports/title";

interface ReportShellProps {
  title: string;
  subtitle?: string;
  /** Joined into the browser title, which becomes the suggested PDF name. */
  documentTitleParts: ReadonlyArray<string | null | undefined>;
  /** Screen-only report options, shown in the toolbar. */
  options?: ReactNode;
  children: ReactNode;
}

export function ReportShell({
  title,
  subtitle,
  documentTitleParts,
  options,
  children,
}: ReportShellProps) {
  const t = useTranslations("reports");
  const locale = useLocale();
  const documentTitle = buildReportDocumentTitle(documentTitleParts);

  useEffect(() => {
    document.title = documentTitle;
  }, [documentTitle]);

  const generatedDate = new Intl.DateTimeFormat(locale === "he" ? "he-IL" : "en-IL", {
    dateStyle: "medium",
  }).format(new Date());

  return (
    <div className="report-page min-h-screen w-full py-6 print:py-0">
      <div className="mx-auto mb-4 flex max-w-[210mm] flex-wrap items-center justify-between gap-3 px-4 print:hidden">
        <div className="flex flex-wrap items-center gap-4">{options}</div>
        <div className="flex flex-wrap items-center gap-3">
          <p className="max-w-xs text-xs text-muted-foreground">{t("printHint")}</p>
          <Button onClick={() => window.print()} className="gap-1.5">
            <Printer className="size-4" aria-hidden="true" />
            {t("savePdf")}
          </Button>
        </div>
      </div>

      <article className="report-sheet mx-auto max-w-[210mm] space-y-6 rounded-sm p-[14mm] shadow-lg">
        <header className="space-y-1 border-b border-border pb-4">
          <h1 dir="auto" className="font-serif text-3xl tracking-tight">
            {title}
          </h1>
          {subtitle ? <p className="text-sm text-muted-foreground">{subtitle}</p> : null}
        </header>
        {children}
        <footer className="border-t border-border pt-3 text-[11px] text-muted-foreground">
          {t("generatedOn", { date: generatedDate })}
        </footer>
      </article>
    </div>
  );
}

export function ReportSection({
  title,
  allowBreak = false,
  children,
}: {
  title: string;
  /** Long lists may run onto the next page; their rows still never split. */
  allowBreak?: boolean;
  children: ReactNode;
}) {
  return (
    <section className={allowBreak ? "space-y-3" : "report-avoid-break space-y-3"}>
      <h2 className="text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
        {title}
      </h2>
      {children}
    </section>
  );
}

/** Centered message for the loading and error states, outside the sheet. */
export function ReportMessage({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-screen w-full flex-col items-center justify-center gap-3 p-6 text-sm text-muted-foreground">
      {children}
    </div>
  );
}
