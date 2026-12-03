import { Suspense } from "react";
import type { Metadata } from "next";

import { FsmMappingPage } from "@/components/dashboard/extensions/amc-contracts/fsm-mapping-page";
import { TablePageSkeleton } from "@/components/dashboard/snagging/route-skeletons";
import { NoPageAccess } from "@/components/dashboard/snagging/no-page-access";
import { canSeeFsmMappingPage } from "@/lib/server/amc/page-access";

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
  /* Named accounts only (3 Dec 2026, the user; lib/amc/fsm-mapping-access.ts), checked here, not just in the sidebar. */
  if (!(await canSeeFsmMappingPage())) return <NoPageAccess page="FSM mapping" />;
  return (
    <Suspense fallback={<TablePageSkeleton filters={2} columns={6} />}>
      <FsmMappingPage />
    </Suspense>
  );
}
