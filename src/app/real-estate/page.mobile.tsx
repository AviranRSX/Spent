import { Suspense } from "react";
import { AppShell } from "@/components/layout/app-shell";
import { RealEstatePage } from "@/components/real-estate/real-estate-page";

// Phone build Real estate, read only. Suspense matches the Trips page, so the
// shell renders the same way in a static export.
export default function MobileRealEstate() {
  return (
    <AppShell>
      <Suspense fallback={null}>
        <RealEstatePage />
      </Suspense>
    </AppShell>
  );
}
