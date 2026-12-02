import { Suspense } from "react";
import type { Metadata } from "next";

import { FsmMappingPage } from "@/components/dashboard/extensions/amc-contracts/fsm-mapping-page";
import { TablePageSkeleton } from "@/components/dashboard/snagging/route-skeletons";
import { NoPageAccess } from "@/components/dashboard/snagging/no-page-access";
import { canSeeAmcPage } from "@/lib/server/amc/page-access";
import { ResourceType } from "@/types/types";

export const metadata: Metadata = {
  title: "FSM mapping | AMC",
  robots: { index: false, follow: false },
};

/*
  AMC -> FSM mapping (2 Dec 2026): what is sent to Zoho FSM, its errors and
  the sync options. The tab is read from the address (?tab=jobs), which
  needs a Suspense boundary.
*/
export default async function FsmMappingRoute() {
  /* The page's own permission decides the page, not just the sidebar entry (as Snagging). */
  if (!(await canSeeAmcPage(ResourceType.AMC_FSM_MAPPING))) return <NoPageAccess page="FSM mapping" />;
  return (
    <Suspense fallback={<TablePageSkeleton filters={2} columns={6} />}>
      <FsmMappingPage />
    </Suspense>
  );
}
