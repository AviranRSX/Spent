"use client";

import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { AlertTriangle, Trash2 } from "lucide-react";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from "@/components/ui/sheet";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { Input, InputGroup } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  deleteCategory,
  getCategories,
  setCategoryParent,
  setCategoryTripVersionOf,
  updateBudget,
  updateCategoryBudgetMode,
  updateCategorySigned,
  updateCategoryDescription,
} from "@/lib/api";
import type { Category, CategoryWithData } from "@/lib/types";
import { canOfferTripVersion } from "@/lib/trips/trip-versions";

const NONE_VALUE = "__none__";
const DESCRIPTION_MAX = 500;

export interface CategoryDetailSheetProps {
  categoryId: number | null;
  data: CategoryWithData | null;
  onClose: () => void;
}

export function CategoryDetailSheet({
  categoryId,
  data,
  onClose,
}: CategoryDetailSheetProps) {
  const open = categoryId !== null;
  const { data: allCategories } = useQuery({
    queryKey: ["categories"],
    queryFn: () => getCategories(),
    enabled: open,
  });
  const category = useMemo(
    () => allCategories?.find((c) => c.id === categoryId) ?? null,
    [allCategories, categoryId]
  );

  return (
    <Sheet
      open={open}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
    >
      <SheetContent
        side="right"
        className="w-full p-0 sm:max-w-md! md:max-w-lg!"
      >
        {category ? (
          <Body
            category={category}
            data={data}
            allCategories={allCategories ?? []}
            onClose={onClose}
          />
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

function Body({
  category,
  data,
  allCategories,
  onClose,
}: {
  category: Category;
  data: CategoryWithData | null;
  allCategories: Category[];
  onClose: () => void;
}) {
  const sameKind = allCategories.filter(
    (c) => c.kind === category.kind && c.id !== category.id
  );
  const eligibleParents = sameKind
    .filter((c) => c.parentId == null)
    .sort((a, b) => a.name.localeCompare(b.name));
  const childCategories = useMemo(
    () =>
      allCategories
        .filter((c) => c.parentId === category.id)
        .sort((a, b) => a.name.localeCompare(b.name)),
    [allCategories, category.id]
  );
  const isParentGroup = childCategories.length > 0 || data?.isParent === true;
  // Only an expense leaf in the travel group that no trip version points at.
  const canBeTripVersion = !isParentGroup && canOfferTripVersion(category, allCategories);

  return (
    <div className="flex h-full flex-col overflow-y-auto">
      <SheetHeader
        className="gap-3 border-b border-border/40 p-6"
        style={{
          background: tint(category.color, 0.15),
        }}
      >
        <div className="flex items-center gap-3">
          <div
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-background/70"
          >
            <span
              className="h-3 w-3 rounded-full"
              style={{ background: category.color }}
            />
          </div>
          <div className="min-w-0 flex-1">
            <SheetTitle>{category.name}</SheetTitle>
            <SheetDescription className="mt-0.5">
              {category.kind === "expense" ? "Expense" : "Income"} category
              {data?.parentName ? ` · in ${data.parentName}` : ""}
            </SheetDescription>
          </div>
        </div>
      </SheetHeader>

      <div className="flex-1 space-y-6 p-6">
        <BudgetSection category={category} data={data} isParentGroup={isParentGroup} />

        <GroupSection
          category={category}
          eligibleParents={eligibleParents}
        />

        {canBeTripVersion ? (
          <TripVersionSection category={category} allCategories={allCategories} />
        ) : null}

        <DescriptionSection category={category} />

        <DeleteCategorySection
          category={category}
          transactionCount={data?.transactionCount ?? 0}
          isParentGroup={isParentGroup}
          childCategories={childCategories}
          onDeleted={onClose}
        />
      </div>
    </div>
  );
}

function parseDeleteCategoryError(message: string): string[] | null {
  try {
    const body = JSON.parse(message) as {
      error?: string;
      children?: { name: string }[];
    };
    if (body.error === "has-children" && body.children?.length) {
      return body.children.map((c) => c.name);
    }
  } catch {
    /* not JSON */
  }
  return null;
}

function DeleteCategorySection({
  category,
  transactionCount,
  isParentGroup,
  childCategories,
  onDeleted,
}: {
  category: Category;
  transactionCount: number;
  isParentGroup: boolean;
  childCategories: Category[];
  onDeleted: () => void;
}) {
  const t = useTranslations("settings.categories");
  const tCommon = useTranslations("common");
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);

  const mutation = useMutation({
    mutationFn: () => deleteCategory(category.id),
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: ["categories"] });
      queryClient.invalidateQueries({ queryKey: ["summary"] });
      queryClient.invalidateQueries({ queryKey: ["transactions"] });
      toast.success(
        t("deletedToast", { count: result.unassignedTransactionCount })
      );
      setOpen(false);
      onDeleted();
    },
    onError: (err: Error) => {
      const names =
        parseDeleteCategoryError(err.message) ??
        (childCategories.length > 0
          ? childCategories.map((c) => c.name)
          : null);
      if (names && names.length > 0) {
        toast.error(t("deleteHasChildrenNamed", { names: names.join(", ") }));
      } else if (
        err.message.includes("has-children") ||
        err.message.includes("409")
      ) {
        toast.error(t("deleteHasChildren"));
      } else {
        toast.error(t("deleteFailed"));
      }
    },
  });

  return (
    <>
      <section className="rounded-xl border border-destructive/30 bg-destructive/5 p-4">
        <div className="flex items-start gap-3">
          <AlertTriangle className="h-4 w-4 shrink-0 text-destructive" />
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium">{t("deleteTitle")}</div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {isParentGroup ? t("deleteParentHint") : t("deleteHint")}
            </p>
            {isParentGroup && childCategories.length > 0 ? (
              <ul className="mt-2 list-disc space-y-0.5 ps-4 text-xs text-foreground/80">
                {childCategories.map((child) => (
                  <li key={child.id}>{child.name}</li>
                ))}
              </ul>
            ) : null}
            <Button
              variant="destructive"
              size="sm"
              className="mt-3 gap-1.5"
              onClick={() => setOpen(true)}
              disabled={isParentGroup}
            >
              <Trash2 className="h-3.5 w-3.5" />
              {t("deleteButton")}
            </Button>
          </div>
        </div>
      </section>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {t("confirmDeleteTitle", { name: category.name })}
            </DialogTitle>
            <DialogDescription>
              {t("confirmDeleteDescription", { count: transactionCount })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>
              {tCommon("cancel")}
            </Button>
            <Button
              variant="destructive"
              onClick={() => mutation.mutate()}
              disabled={mutation.isPending}
            >
              {mutation.isPending ? tCommon("deleting") : t("deleteButton")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function BudgetSection({
  category,
  data,
  isParentGroup,
}: {
  category: Category;
  data: CategoryWithData | null;
  /** Groups hold no rows, so "counts both ways" is hidden for them. */
  isParentGroup: boolean;
}) {
  const queryClient = useQueryClient();
  const isBudgeted = category.budgetMode === "budgeted";
  const t = useTranslations("settings.categories");

  const signedMutation = useMutation({
    mutationFn: (next: boolean) => updateCategorySigned(category.id, next),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["summary"] });
      queryClient.invalidateQueries({ queryKey: ["categories"] });
    },
    onError: (err) => {
      toast.error(
        err instanceof Error && err.message.includes("holds-other-kind")
          ? t("signedOffHoldsOtherKind")
          : t("signedSaveFailed")
      );
    },
  });

  const modeMutation = useMutation({
    mutationFn: (next: "budgeted" | "tracking") =>
      updateCategoryBudgetMode(category.id, next),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["summary"] });
      queryClient.invalidateQueries({ queryKey: ["categories"] });
    },
  });

  const budgetMutation = useMutation({
    mutationFn: (amount: number | null) => updateBudget(category.id, amount),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["summary"] });
    },
  });

  const [amount, setAmount] = useState(
    data ? String(Math.round(data.budget)) : ""
  );

  useEffect(() => {
    if (data) setAmount(String(Math.round(data.budget)));
  }, [data]);

  const handleBlur = () => {
    if (!data) return;
    const parsed = Number(amount);
    if (!Number.isFinite(parsed) || parsed < 0) return;
    if (Math.round(parsed) === Math.round(data.budget)) return;
    budgetMutation.mutate(parsed);
  };

  return (
    <section>
      <div className="text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground">
        Budget
      </div>
      <div className="mt-3 rounded-xl border border-border bg-card p-4">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0 flex-1 space-y-1">
            <Label
              htmlFor={`mode-${category.id}`}
              className="text-sm font-medium"
            >
              {isBudgeted ? "Budgeted" : "Tracking only"}
            </Label>
            <p className="text-xs text-muted-foreground">
              {isBudgeted
                ? "Show progress vs a monthly target."
                : "Show spending without a target."}
            </p>
          </div>
          <Switch
            id={`mode-${category.id}`}
            checked={isBudgeted}
            onCheckedChange={(next) =>
              modeMutation.mutate(next ? "budgeted" : "tracking")
            }
          />
        </div>

        {isBudgeted ? (
          <div className="mt-4 space-y-1.5">
            <Label htmlFor={`budget-${category.id}`}>Monthly budget</Label>
            <InputGroup prefix="₪">
              <Input
                id={`budget-${category.id}`}
                type="number"
                className="text-end tabular-nums"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                onBlur={handleBlur}
                min={0}
              />
            </InputGroup>
            {data ? (
              <p className="text-[11px] text-muted-foreground">
                Spent ₪{Math.round(data.spent).toLocaleString("en-IL")} this
                month
                {data.vsTypical && data.vsTypical.typical > 0 ? (
                  <>
                    {" "}
                    · typical ≈ ₪
                    {Math.round(data.vsTypical.typical).toLocaleString(
                      "en-IL"
                    )}
                  </>
                ) : null}
              </p>
            ) : null}
          </div>
        ) : null}

        {isParentGroup && !category.signed ? null : (
          <div className="mt-4 flex items-start justify-between gap-4 border-t border-border pt-4">
            <div className="min-w-0 flex-1 space-y-1">
              <Label
                htmlFor={`signed-${category.id}`}
                className="text-sm font-medium"
              >
                {t("signedLabel")}
              </Label>
              <p className="text-xs text-muted-foreground">{t("signedHint")}</p>
            </div>
            <Switch
              id={`signed-${category.id}`}
              checked={category.signed}
              onCheckedChange={(next) => signedMutation.mutate(next)}
            />
          </div>
        )}
      </div>
    </section>
  );
}

function GroupSection({
  category,
  eligibleParents,
}: {
  category: Category;
  eligibleParents: Category[];
}) {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: (parentId: number | null) =>
      setCategoryParent(category.id, parentId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["categories"] });
      queryClient.invalidateQueries({ queryKey: ["summary"] });
      toast.success("Group updated");
    },
    onError: (err: Error) => {
      const reason = err.message;
      if (reason === "kind-mismatch") {
        toast.error("Parent must be the same kind (expense or income).");
      } else if (reason === "not-leaf-target") {
        toast.error("Parent must be a top-level category.");
      } else if (reason === "child-has-children") {
        toast.error(
          "Can't move a category that already has sub-categories under it."
        );
      } else {
        toast.error("Couldn't update parent.");
      }
    },
  });
  const current =
    category.parentId == null ? NONE_VALUE : String(category.parentId);

  return (
    <section>
      <div className="text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground">
        Group
      </div>
      <div className="mt-3 rounded-xl border border-border bg-card p-4 space-y-2">
        <Label>Parent group</Label>
        <Select
          value={current}
          onValueChange={(v) => {
            if (!v) return;
            const next = v === NONE_VALUE ? null : Number(v);
            mutation.mutate(next);
          }}
        >
          <SelectTrigger>
            <SelectValue>
              {(value: string) =>
                value === NONE_VALUE
                  ? "(no parent)"
                  : eligibleParents.find((p) => String(p.id) === value)?.name ??
                    "(no parent)"
              }
            </SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NONE_VALUE}>(no parent)</SelectItem>
            {eligibleParents.map((p) => (
              <SelectItem key={p.id} value={String(p.id)}>
                {p.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <p className="text-[11px] text-muted-foreground">
          Use a parent group to roll spending up. Most users keep the defaults.
        </p>
      </div>
    </section>
  );
}

const TRIP_VERSION_ERROR_KEYS = {
  "not-leaf": "tripVersionErrorNotLeaf",
  "not-expense": "tripVersionErrorNotExpense",
  "already-has-version": "tripVersionErrorAlreadyHasVersion",
  self: "tripVersionErrorSelf",
  "not-found": "tripVersionErrorNotFound",
} as const;

function tripVersionErrorKey(message: string) {
  try {
    const { error } = JSON.parse(message) as { error?: string };
    if (error && error in TRIP_VERSION_ERROR_KEYS) {
      return TRIP_VERSION_ERROR_KEYS[error as keyof typeof TRIP_VERSION_ERROR_KEYS];
    }
  } catch {
    /* not JSON */
  }
  return "tripVersionErrorFailed";
}

function TripVersionSection({
  category,
  allCategories,
}: {
  category: Category;
  allCategories: Category[];
}) {
  const t = useTranslations("settings.categories");
  const queryClient = useQueryClient();
  const current = category.tripVersionOf;

  // Childless expense categories that are not trip versions and have no other
  // trip version. The current target always stays listed.
  const options = useMemo(() => {
    const parentIds = new Set(allCategories.map((c) => c.parentId));
    const taken = new Set(
      allCategories
        .filter((c) => c.tripVersionOf != null && c.id !== category.id)
        .map((c) => c.tripVersionOf)
    );
    return allCategories
      .filter(
        (c) =>
          c.id === current ||
          (c.kind === "expense" &&
            c.id !== category.id &&
            !parentIds.has(c.id) &&
            c.tripVersionOf == null &&
            !taken.has(c.id))
      )
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [allCategories, category.id, current]);

  const mutation = useMutation({
    mutationFn: (next: number | null) => setCategoryTripVersionOf(category.id, next),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["categories"] });
      toast.success(t("tripVersionSaved"));
    },
    onError: (err: Error) => {
      toast.error(t(tripVersionErrorKey(err.message)));
    },
  });

  const value = current == null ? NONE_VALUE : String(current);

  return (
    <section>
      <div className="text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground">
        {t("tripVersionTitle")}
      </div>
      <div className="mt-3 rounded-xl border border-border bg-card p-4 space-y-2">
        <Label>{t("tripVersionLabel")}</Label>
        <Select
          value={value}
          onValueChange={(v) => {
            if (!v || v === value) return;
            mutation.mutate(v === NONE_VALUE ? null : Number(v));
          }}
          disabled={mutation.isPending}
        >
          <SelectTrigger>
            <SelectValue>
              {(v: string) =>
                options.find((c) => String(c.id) === v)?.name ?? t("tripVersionNone")
              }
            </SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NONE_VALUE}>{t("tripVersionNone")}</SelectItem>
            {options.map((c) => (
              <SelectItem key={c.id} value={String(c.id)}>
                {c.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <p className="text-[11px] text-muted-foreground">{t("tripVersionHint")}</p>
      </div>
    </section>
  );
}

function DescriptionSection({ category }: { category: Category }) {
  const queryClient = useQueryClient();
  const [value, setValue] = useState(category.description ?? "");
  useEffect(() => {
    setValue(category.description ?? "");
  }, [category.description]);

  const mutation = useMutation({
    mutationFn: (next: string | null) =>
      updateCategoryDescription(category.id, next),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["categories"] });
      toast.success("Description saved");
    },
    onError: (err: Error) => {
      toast.error(err.message || "Couldn't save description");
    },
  });

  const handleBlur = () => {
    const trimmed = value.trim();
    const current = (category.description ?? "").trim();
    if (trimmed === current) return;
    if (trimmed.length > DESCRIPTION_MAX) {
      toast.error(
        `Description must be ${DESCRIPTION_MAX} characters or fewer.`
      );
      return;
    }
    mutation.mutate(trimmed.length === 0 ? null : trimmed);
  };

  return (
    <section>
      <div className="text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground">
        AI hint
      </div>
      <div className="mt-3 rounded-xl border border-border bg-card p-4 space-y-2">
        <Label htmlFor={`desc-${category.id}`}>Description</Label>
        <textarea
          id={`desc-${category.id}`}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onBlur={handleBlur}
          rows={4}
          maxLength={DESCRIPTION_MAX}
          placeholder={`Describe what belongs in "${category.name}" — and what does NOT.`}
          className="block w-full resize-y rounded-md border border-input bg-background px-3 py-2 text-sm shadow-sm transition-colors placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
          disabled={mutation.isPending}
        />
        <div className="flex items-center justify-between text-[11px] text-muted-foreground">
          <span>Sent to the AI on every categorize.</span>
          <span className="tabular-nums">
            {value.length} / {DESCRIPTION_MAX}
          </span>
        </div>
      </div>
    </section>
  );
}

function tint(color: string, alpha: number): string {
  return `color-mix(in oklch, ${color} ${Math.round(alpha * 100)}%, var(--card))`;
}
