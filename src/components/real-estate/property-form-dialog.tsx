"use client";

import { useState, type FormEvent } from "react";
import { useMutation } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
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
import { updateProperty } from "@/lib/api";
import { parsePropertyInput } from "@/lib/real-estate/validation";
import type { Property, PropertyInput } from "@/lib/real-estate/types";
import { useInvalidateRealEstate } from "./use-real-estate";

type FormError = "invalid_name" | "invalid_date";

/** Validates the name and purchase date the same way the server does. */
export function usePropertyFields(initial?: Pick<Property, "name" | "purchaseDate">) {
  const [name, setName] = useState(initial?.name ?? "");
  const [purchaseDate, setPurchaseDate] = useState(initial?.purchaseDate ?? "");
  const [error, setError] = useState<FormError | null>(null);

  const validate = (): PropertyInput | null => {
    const parsed = parsePropertyInput({ name, purchaseDate: purchaseDate === "" ? null : purchaseDate });
    if (!parsed.ok) {
      setError(parsed.error === "invalid_date" ? "invalid_date" : "invalid_name");
      return null;
    }
    setError(null);
    return parsed.value;
  };

  return { name, setName, purchaseDate, setPurchaseDate, error, validate };
}

export function PropertyFields({
  idPrefix,
  fields,
}: {
  idPrefix: string;
  fields: ReturnType<typeof usePropertyFields>;
}) {
  const t = useTranslations("realEstate.form");
  return (
    <div className="space-y-4">
      <div className="space-y-1.5">
        <Label htmlFor={`${idPrefix}-name`}>{t("name")}</Label>
        <Input
          id={`${idPrefix}-name`}
          value={fields.name}
          onChange={(e) => fields.setName(e.target.value)}
          placeholder={t("namePlaceholder")}
          maxLength={200}
          aria-invalid={fields.error === "invalid_name" || undefined}
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={`${idPrefix}-date`}>{t("purchaseDate")}</Label>
        <Input
          id={`${idPrefix}-date`}
          type="date"
          value={fields.purchaseDate}
          onChange={(e) => fields.setPurchaseDate(e.target.value)}
          aria-invalid={fields.error === "invalid_date" || undefined}
          aria-describedby={`${idPrefix}-date-hint`}
        />
        <p id={`${idPrefix}-date-hint`} className="text-xs text-muted-foreground">
          {t("purchaseDateHint")}
        </p>
      </div>
      {fields.error ? (
        <p role="alert" className="text-sm text-destructive">
          {t(`errors.${fields.error}`)}
        </p>
      ) : null}
    </div>
  );
}

export function PropertyFormDialog({ property, onClose }: { property: Property; onClose: () => void }) {
  const t = useTranslations("realEstate");
  const invalidate = useInvalidateRealEstate();
  const fields = usePropertyFields(property);

  const mutation = useMutation({
    mutationFn: (input: PropertyInput) => updateProperty(input),
    onSuccess: () => {
      invalidate();
      toast.success(t("form.savedToast"));
      onClose();
    },
    onError: () => toast.error(t("errorToast")),
  });

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const input = fields.validate();
    if (input) mutation.mutate(input);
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
            <DialogTitle className="font-serif text-2xl tracking-tight">{t("form.titleEdit")}</DialogTitle>
            <DialogDescription className="sr-only">{t("form.purchaseDateHint")}</DialogDescription>
          </DialogHeader>
          <PropertyFields idPrefix="property-edit" fields={fields} />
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
