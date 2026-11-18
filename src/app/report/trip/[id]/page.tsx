import { Suspense } from "react";
import { notFound, redirect } from "next/navigation";
import { TripReport } from "@/components/reports/trip-report";
import { canOpenAnyWorkspace } from "@/server/setup/access";

export const dynamic = "force-dynamic";

// Desktop only: there is no page.mobile.tsx, so the phone build leaves it out.
export default async function TripReportPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  if (!canOpenAnyWorkspace()) {
    redirect("/setup");
  }
  const { id: rawId } = await params;
  const id = Number(rawId);
  if (!Number.isInteger(id) || id <= 0) {
    notFound();
  }
  return (
    <Suspense fallback={null}>
      <TripReport tripId={id} />
    </Suspense>
  );
}
