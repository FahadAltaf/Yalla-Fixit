import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { contractErrorResponse, requireContractAccess, requireManagedContract } from "@/lib/server/amc/contract-access";
import { syncContractSlot } from "@/lib/server/amc/fsm-contract-slot";
import { fsmOverview, resendJobs, resyncProposalEstimate, testFsmConnection } from "@/lib/server/amc/fsm-overview";
import { canSeeFsmMapping } from "@/lib/amc/fsm-mapping-access";
import { ActionType, ResourceType } from "@/types/types";

/*
  AMC -> FSM mapping (2 Dec 2026): everything sent to Zoho FSM, its errors,
  and the sync options.

  GET   the page: switches, setup, jobs, estimates, contracts, history
        (portal records only; FSM is not called)
  POST  { action: "test_connection" }                 one read from FSM
        { action: "sync_contract", contractId }       the contract's slot on its FSM client written again
        { action: "sync_estimate", submissionId }     the proposal's estimate status moved again
        { action: "resend_jobs" }                     every refused or out-of-step job sent again (25 at a time)

  A job, a client or a quotation is sent again through its own route
  (/api/amc-fsm-jobs, /api/amc-contracts/[id]/fsm/client,
  /api/amc-field-work/[kind]/[id]/quotation), with that record's rights.
*/

const noStore = { "Cache-Control": "no-store" };
const forbidden = (message: string) => NextResponse.json({ error: message }, { status: 403 });

const actionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("test_connection") }).strict(),
  z.object({ action: z.literal("sync_contract"), contractId: z.string().uuid() }).strict(),
  z.object({ action: z.literal("sync_estimate"), submissionId: z.string().uuid() }).strict(),
  z.object({ action: z.literal("resend_jobs") }).strict(),
]);

export async function GET() {
  const gate = await requireContractAccess();
  if (!gate.ok) return gate.response;
  if (!canSeeFsmMapping(gate.email)) return forbidden("FSM mapping is open to named accounts only.");
  try {
    return NextResponse.json(
      {
        ...(await fsmOverview(gate.admin)),
        canResendAll: gate.canApprove,
        canSyncEstimates: gate.canApprove || gate.can(ResourceType.AMC_PROPOSALS, ActionType.EDIT),
      },
      { headers: noStore },
    );
  } catch (error) {
    return contractErrorResponse(error, "Could not load the FSM overview");
  }
}

export async function POST(req: NextRequest) {
  const parsed = actionSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Invalid request" }, { status: 400 });
  const gate = await requireContractAccess();
  if (!gate.ok) return gate.response;
  if (!canSeeFsmMapping(gate.email)) return forbidden("FSM mapping is open to named accounts only.");
  const actor = { id: gate.userId, label: gate.label };
  const action = parsed.data;
  try {
    switch (action.action) {
      case "test_connection":
        return NextResponse.json(await testFsmConnection(gate.admin), { headers: noStore });
      case "sync_contract": {
        const contract = await requireManagedContract(gate, action.contractId, "write");
        if (!contract.ok) return contract.response;
        const result = await syncContractSlot(gate.admin, action.contractId, actor);
        return NextResponse.json(result, { status: result.ok ? 200 : result.state === "failed" ? 502 : 409 });
      }
      case "sync_estimate": {
        if (!gate.canApprove && !gate.can(ResourceType.AMC_PROPOSALS, ActionType.EDIT)) return forbidden("Only AMC approvers and proposal editors can sync an estimate.");
        const result = await resyncProposalEstimate(gate.admin, action.submissionId);
        return NextResponse.json(result, { status: result.ok ? 200 : 502 });
      }
      case "resend_jobs": {
        if (!gate.canApprove) return forbidden("Only AMC approvers can send every job again.");
        return NextResponse.json(await resendJobs(gate.admin, actor));
      }
    }
  } catch (error) {
    return contractErrorResponse(error, "Could not sync with Zoho FSM");
  }
}
