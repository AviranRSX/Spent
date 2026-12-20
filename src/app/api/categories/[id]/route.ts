import { NextResponse } from "next/server";
import {
  deleteCategory,
  setCategoryParent,
  setTripVersionOf,
  updateCategoryBudgetMode,
  updateCategoryDescription,
  updateCategorySigned,
} from "@/server/db/queries/categories";
import { getWorkspaceIdFromRequest } from "@/server/lib/workspace-context";

const MAX_DESCRIPTION_LENGTH = 500;

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const workspaceId = getWorkspaceIdFromRequest(request);
  const { id } = await params;
  const categoryId = Number(id);
  if (!Number.isFinite(categoryId)) {
    return NextResponse.json({ error: "invalid id" }, { status: 400 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "invalid body" }, { status: 400 });
  }

  const typed = body as {
    budgetMode?: unknown;
    description?: unknown;
    parentId?: unknown;
    signed?: unknown;
    tripVersionOf?: unknown;
  };

  let applied = false;

  if (typed.budgetMode !== undefined) {
    if (typed.budgetMode !== "budgeted" && typed.budgetMode !== "tracking") {
      return NextResponse.json(
        { error: "budgetMode must be 'budgeted' or 'tracking'" },
        { status: 400 }
      );
    }
    const ok = updateCategoryBudgetMode(workspaceId, categoryId, typed.budgetMode);
    if (!ok) {
      return NextResponse.json({ error: "not found" }, { status: 404 });
    }
    applied = true;
  }

  if (typed.description !== undefined) {
    if (typed.description !== null && typeof typed.description !== "string") {
      return NextResponse.json(
        { error: "description must be a string or null" },
        { status: 400 }
      );
    }
    if (
      typeof typed.description === "string" &&
      typed.description.length > MAX_DESCRIPTION_LENGTH
    ) {
      return NextResponse.json(
        { error: `description must be ${MAX_DESCRIPTION_LENGTH} chars or fewer` },
        { status: 400 }
      );
    }
    const ok = updateCategoryDescription(
      workspaceId,
      categoryId,
      typed.description as string | null
    );
    if (!ok) {
      return NextResponse.json({ error: "not found" }, { status: 404 });
    }
    applied = true;
  }

  if (typed.signed !== undefined) {
    if (typeof typed.signed !== "boolean") {
      return NextResponse.json(
        { error: "signed must be a boolean" },
        { status: 400 }
      );
    }
    const signedResult = updateCategorySigned(workspaceId, categoryId, typed.signed);
    if (signedResult === "not-found") {
      return NextResponse.json({ error: "not found" }, { status: 404 });
    }
    if (signedResult === "holds-other-kind") {
      return NextResponse.json(
        {
          error: "holds-other-kind",
          message: "This category still holds rows of the other kind. Move them first.",
        },
        { status: 400 }
      );
    }
    applied = true;
  }

  if (typed.parentId !== undefined) {
    if (typed.parentId !== null && typeof typed.parentId !== "number") {
      return NextResponse.json(
        { error: "parentId must be a number or null" },
        { status: 400 }
      );
    }
    const result = setCategoryParent(
      workspaceId,
      categoryId,
      typed.parentId as number | null
    );
    if (!result.ok) {
      const status =
        result.reason === "not-found" || result.reason === "target-not-found"
          ? 404
          : 400;
      return NextResponse.json(
        { error: result.reason },
        { status }
      );
    }
    applied = true;
  }

  // Linking or unlinking does not re-map rows already filed.
  if (typed.tripVersionOf !== undefined) {
    if (
      typed.tripVersionOf !== null &&
      (typeof typed.tripVersionOf !== "number" || !Number.isInteger(typed.tripVersionOf))
    ) {
      return NextResponse.json(
        { error: "tripVersionOf must be a category id or null" },
        { status: 400 }
      );
    }
    const result = setTripVersionOf(workspaceId, categoryId, typed.tripVersionOf);
    if (!result.ok) {
      const status = result.reason === "not-found" ? 404 : 400;
      return NextResponse.json({ error: result.reason }, { status });
    }
    applied = true;
  }

  if (!applied) {
    return NextResponse.json(
      { error: "no recognized fields in body" },
      { status: 400 }
    );
  }

  return NextResponse.json({ success: true });
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const workspaceId = getWorkspaceIdFromRequest(request);
  const { id } = await params;
  const categoryId = Number(id);
  if (!Number.isFinite(categoryId)) {
    return NextResponse.json({ error: "invalid id" }, { status: 400 });
  }

  const result = deleteCategory(workspaceId, categoryId);
  if (!result.ok) {
    if (result.reason === "not-found") {
      return NextResponse.json({ error: "not found" }, { status: 404 });
    }
    return NextResponse.json(
      {
        error: "has-children",
        message:
          "This category has subcategories. Delete each one before deleting this group.",
        children: result.children ?? [],
      },
      { status: 409 }
    );
  }

  return NextResponse.json({
    success: true,
    deletedCategoryId: result.deletedCategoryId,
    unassignedTransactionCount: result.unassignedTransactionCount,
  });
}
