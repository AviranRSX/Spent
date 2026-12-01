"use client";

import { useTranslations } from "next-intl";
import {
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { translateCategoryName } from "@/lib/i18n-data";
import type { Category } from "@/lib/types";

interface CrossKindMenuItemsProps {
  /** The row's kind; the heading names the other kind. */
  rowKind: "expense" | "income";
  /** `pickerCategories(...).crossKind`. */
  categories: Category[];
  /** `pickerCategories(...).moveBack`: the list moves the row back to its natural kind. */
  moveBack?: boolean;
  currentCategoryId?: number | null;
  onPick: (category: Category) => void;
}

/**
 * The "Counts as income" / "Counts as spending" section at the end of a
 * transaction's category menu, or "Move back to ..." for a row that was moved
 * away from its natural kind. Renders nothing when the list is empty.
 */
export function CrossKindMenuItems({
  rowKind,
  categories,
  moveBack = false,
  currentCategoryId,
  onPick,
}: CrossKindMenuItemsProps) {
  const t = useTranslations("transactions");
  const tCat = useTranslations("categoriesSeeded");
  if (categories.length === 0) return null;
  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuGroup>
        <DropdownMenuLabel>
          {crossKindHeading(rowKind, moveBack, t)}
        </DropdownMenuLabel>
        {categories.map((cat) => (
          <DropdownMenuItem
            key={cat.id}
            disabled={cat.id === currentCategoryId}
            onClick={() => onPick(cat)}
          >
            <span
              className="me-2 size-2 shrink-0 rounded-full"
              style={{ backgroundColor: cat.color }}
              aria-hidden="true"
            />
            {translateCategoryName(cat.name, tCat)}
          </DropdownMenuItem>
        ))}
      </DropdownMenuGroup>
    </>
  );
}

/** Heading for the cross-kind section; shared by menus and the rule dialog's select. */
export function crossKindHeading(
  rowKind: "expense" | "income",
  moveBack: boolean,
  t: (key: "pickerCountsAsIncome" | "pickerCountsAsSpending" | "pickerMoveBackToIncome" | "pickerMoveBackToSpending") => string
): string {
  if (moveBack) {
    return rowKind === "expense" ? t("pickerMoveBackToIncome") : t("pickerMoveBackToSpending");
  }
  return rowKind === "expense" ? t("pickerCountsAsIncome") : t("pickerCountsAsSpending");
}
