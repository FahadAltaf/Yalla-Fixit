import { TablePageSkeleton } from "@/components/dashboard/snagging/route-skeletons";

/** FSM mapping while the page loads: heading, figures, then the table card. */
export default function Loading() {
  return <TablePageSkeleton filters={2} columns={6} />;
}
