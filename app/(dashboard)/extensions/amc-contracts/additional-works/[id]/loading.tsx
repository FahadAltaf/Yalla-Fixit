import { DetailHeaderSkeleton } from "@/components/amc/contracts/detail-header";
import { SectionSkeleton } from "@/components/shared/kaizen-states";

/** An additional work while its page loads: the header card, then a section. */
export default function AdditionalWorkLoading() {
  return (
    <div className="flex w-full flex-1 flex-col gap-6">
      <DetailHeaderSkeleton />
      <SectionSkeleton />
    </div>
  );
}
