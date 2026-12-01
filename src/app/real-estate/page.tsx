import { Suspense } from "react";
import { redirect } from "next/navigation";
import { AppShell } from "@/components/layout/app-shell";
import { RealEstatePage } from "@/components/real-estate/real-estate-page";
import { canOpenAnyWorkspace } from "@/server/setup/access";

export const dynamic = "force-dynamic";

export default function RealEstate() {
  if (!canOpenAnyWorkspace()) {
    redirect("/setup");
  }
  return (
    <AppShell>
      <Suspense fallback={null}>
        <RealEstatePage />
      </Suspense>
    </AppShell>
  );
}
