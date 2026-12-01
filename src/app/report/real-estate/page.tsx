import { Suspense } from "react";
import { redirect } from "next/navigation";
import { RealEstateReport } from "@/components/reports/real-estate-report";
import { canOpenAnyWorkspace } from "@/server/setup/access";

export const dynamic = "force-dynamic";

// Desktop only: there is no page.mobile.tsx, so the phone build leaves it out.
export default function RealEstateReportPage() {
  if (!canOpenAnyWorkspace()) {
    redirect("/setup");
  }
  return (
    <Suspense fallback={null}>
      <RealEstateReport />
    </Suspense>
  );
}
