"use client";

import type { FormEvent } from "react";
import { useMutation } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { House } from "lucide-react";
import { Button } from "@/components/ui/button";
import { createProperty } from "@/lib/api";
import { IS_MOBILE } from "@/lib/platform";
import type { PropertyInput } from "@/lib/real-estate/types";
import { PropertyFields, usePropertyFields } from "./property-form-dialog";
import { useInvalidateRealEstate } from "./use-real-estate";

export function PropertyEmptyState() {
  const t = useTranslations("realEstate");

  return (
    <div className="mx-auto max-w-xl rounded-3xl border border-border bg-card p-6 md:p-8">
      <div className="flex size-11 items-center justify-center rounded-2xl bg-[color-mix(in_oklch,var(--chart-income)_14%,transparent)] text-[var(--chart-income)]">
        <House className="size-5" aria-hidden="true" />
      </div>
      <h2 className="mt-4 font-serif text-3xl tracking-tight">{t("empty.title")}</h2>
      <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{t("empty.body")}</p>
      {/* Creating a property is a write the phone leaves to the PC. */}
      {IS_MOBILE ? (
        <p className="mt-6 rounded-2xl bg-muted/50 px-4 py-3 text-sm text-muted-foreground">
          {t("empty.mobile")}
        </p>
      ) : (
        <CreatePropertyForm />
      )}
    </div>
  );
}

function CreatePropertyForm() {
  const t = useTranslations("realEstate");
  const invalidate = useInvalidateRealEstate();
  const fields = usePropertyFields();

  const mutation = useMutation({
    mutationFn: (input: PropertyInput) => createProperty(input),
    onSuccess: () => {
      invalidate();
      toast.success(t("form.savedToast"));
    },
    onError: () => toast.error(t("errorToast")),
  });

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const input = fields.validate();
    if (input) mutation.mutate(input);
  };

  return (
    <form onSubmit={handleSubmit} className="mt-6 space-y-5 border-t border-border/60 pt-6" noValidate>
      <PropertyFields idPrefix="property-new" fields={fields} />
      <p className="text-xs leading-relaxed text-muted-foreground">{t("empty.categories")}</p>
      <div className="flex justify-end">
        <Button type="submit" disabled={mutation.isPending}>
          {mutation.isPending ? t("form.creating") : t("form.create")}
        </Button>
      </div>
    </form>
  );
}
