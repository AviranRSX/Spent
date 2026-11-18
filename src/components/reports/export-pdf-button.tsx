"use client";

import { useTranslations } from "next-intl";
import { FileDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { IS_MOBILE } from "@/lib/platform";

/** Opens a print-ready report in a new tab. Reports are PC only. */
export function ExportPdfButton({ href }: { href: string }) {
  const t = useTranslations("reports");
  if (IS_MOBILE) return null;
  return (
    <Button
      variant="outline"
      size="sm"
      onClick={() => window.open(href, "_blank", "noopener")}
      className="gap-1.5"
    >
      <FileDown className="size-3.5" aria-hidden="true" />
      {t("exportPdf")}
    </Button>
  );
}
