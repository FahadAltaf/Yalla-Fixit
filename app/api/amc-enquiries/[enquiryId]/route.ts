import { NextRequest, NextResponse } from "next/server";

import { updateEnquirySchema } from "@/lib/amc/enquiries";
import { UUID } from "@/lib/server/amc/business-schemas";
import { readAmcConfig } from "@/lib/server/amc/config";
import { contractErrorResponse } from "@/lib/server/amc/contract-access";
import { followProposalStages, getEnquiry, listFollowUps, listSiteVisits, updateEnquiry } from "@/lib/server/amc/enquiries";
import { requireEnquiryAccess } from "@/lib/server/amc/enquiry-access";
import { listStatusHistory } from "@/lib/server/amc/status-history";
import { ActionType } from "@/types/types";

const notFound = () => NextResponse.json({ error: "Enquiry not found." }, { status: 404 });

/** One enquiry with its follow-ups, site visits and stage history; PATCH edits its details or owner. */
export async function GET(_req: NextRequest, ctx: { params: Promise<{ enquiryId: string }> }) {
  const gate = await requireEnquiryAccess();
  if (!gate.ok) return gate.response;
  const { enquiryId } = await ctx.params;
  if (!UUID.test(enquiryId)) return notFound();
  try {
    /*
      At the stage its proposal stands for first (2 Dec 2026), so the stage and
      its history below include a step it missed. Then the follow-ups, visits
      and history, which need only the id, are read with the enquiry.
    */
    const config = await readAmcConfig(gate.admin);
    const { data: row } = await gate.admin.from("amc_enquiries").select("id, stage, submission_id").eq("id", enquiryId).maybeSingle<{ id: string; stage: string; submission_id: string | null }>();
    if (row) await followProposalStages(gate.admin, config, [row]);
    const [enquiry, followUps, siteVisits, history] = await Promise.all([
      getEnquiry(gate.admin, enquiryId, config),
      listFollowUps(gate.admin, enquiryId),
      listSiteVisits(gate.admin, enquiryId),
      listStatusHistory(gate.admin, "enquiry", enquiryId),
    ]);
    return NextResponse.json(
      { enquiry, followUps, siteVisits, history, canEdit: gate.canEdit },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return contractErrorResponse(error, "Could not load the enquiry");
  }
}

export async function PATCH(req: NextRequest, ctx: { params: Promise<{ enquiryId: string }> }) {
  const gate = await requireEnquiryAccess(ActionType.EDIT);
  if (!gate.ok) return gate.response;
  const { enquiryId } = await ctx.params;
  if (!UUID.test(enquiryId)) return notFound();
  const parsed = updateEnquirySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Invalid request" }, { status: 400 });
  try {
    const enquiry = await updateEnquiry(gate.admin, enquiryId, parsed.data, gate.actor, await readAmcConfig(gate.admin));
    return NextResponse.json({ enquiry });
  } catch (error) {
    return contractErrorResponse(error, "Could not save the enquiry");
  }
}
