import { AnalyticsSkeleton } from "@/components/snagging/route-skeletons";

/** Analytics while it loads: figures, then the charts and tables. */
export default function SnaggingAnalyticsLoading() {
  return <AnalyticsSkeleton />;
}
