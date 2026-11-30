import { aboveCardProblem } from "@/lib/amc/pricing";
import { NextRequest, NextResponse } from "next/server";

import { proposalRights } from "@/lib/amc/proposal-team";
import { proposalViewerRoles } from "@/lib/server/amc/proposal-roles";
import { z } from "zod";

import { hasResourceAction } from "@/lib/role-permissions";
import { canApproveAmc } from "@/components/dashboard/extensions/amc/amc-settings";
import { readAmcSettings } from "@/lib/server/amc/settings";
import { canUseAmc } from "@/components/dashboard/extensions/amc/amc-constants";
import { recordAmcAudit } from "@/lib/server/amc/audit";
import { createAdminServerClient } from "@/lib/supabase/supabase-helpers";
import { getAuthenticatedUserAccess } from "@/lib/server/user-access";
import { ActionType, ResourceType } from "@/types/types";
import {
  STALE_CLIENT_DECISION_FIELDS,
  checkInternalTransition,
} from "@/lib/amc/workflow";
import { submittableProblem } from "@/lib/server/amc/pricing";
import { submissionRateProblem } from "@/lib/server/amc/rate-card";
import { notifyProposalEvent } from "@/lib/server/amc/notifications";
import { decideStep, shareProposal } from "@/lib/server/amc/approval-ladder";
import { readAmcConfig } from "@/lib/server/amc/config";
import { ContractError } from "@/lib/server/amc/contracts";
import { siteVisitProblem } from "@/lib/server/amc/enquiry-proposal";
import { checkTerm } from "@/lib/amc/contract-lifecycle";
import { proposalTermMonths } from "@/lib/amc/contracts";

import { overlapWarning, overlappingContracts } from "@/lib/server/amc/contract-overlaps";
/**
 * The internal half of the approval flow (FR5.1–FR5.3, FR5.9).
 *
 *   submit     owner   draft | sent_back  ->  awaiting_approval
 *   approve    approver    awaiting_approval  ->  approved
 *   send_back  approver    awaiting_approval  ->  sent_back (reason required)
 *
 * Nothing here reaches the client. FR5.1 is explicit: "Nothing goes to the
 * client before internal approval." Sending is phase 5, and only from
 * 'approved'.
 *
 * Two gates, deliberately different (FRD §4 vs FR5.3):
 *   - AMC view or approve permission says who may use the module at all
 *   - the AMC Settings approver list, or role_access amc/approve when the
 *     list is empty, says who may decide
 *
 * The transition rules, including whether a creator may approve their own
 * proposal, live in lib/amc/workflow.ts.
 *
 * Phase 5 (BRD 5.5, DEV-369): submit is "share". The four triggers decide
 * whether the proposal is approved at once or climbs the configured ladder
 * (lib/server/amc/approval-ladder.ts), and approve / reject / return act on
 * the open level. Before 20261007150000, or for a proposal submitted before
 * the ladder, the single-approver flow below still applies.
 */

const actionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("submit"), id: z.string().uuid() }),
  z.object({ action: z.literal("approve"), id: z.string().uuid() }),
  z.object({
    action: z.literal("reject"),
    id: z.string().uuid(),
    reason: z.string().trim().min(1, "Give a reason so the owner knows why"),
  }),
  z.object({
    action: z.literal("send_back"),
    id: z.string().uuid(),
    /* FR5.2 — "send it back with a reason". A blank reason gives the owner
       nothing to act on, so it is required rather than merely prompted. */
    reason: z
      .string()
      .trim()
      .min(1, "Give a reason so the owner knows what to fix"),
  }),
]);

const SELECT =
  "id, owner_id, status, customer, final_price, submitted_at, decided_at, sent_back_reason";
/* Submit also needs the rows, to check every ticked service is priced. */
const SELECT_WITH_SERVICES = `${SELECT}, services`;

export async function POST(req: NextRequest) {
  const access = await getAuthenticatedUserAccess();
  if (!access.profile || !access.accessUser) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!canUseAmc(access.accessUser)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const parsed = actionSchema.safeParse(await req.json());
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const { profile, accessUser } = access;
  const body = parsed.data;
  const admin = await createAdminServerClient();
  const actorLabel = profile.full_name ?? profile.email ?? null;

  const { data: existing, error: fetchError } = await admin
    .from("amc_submissions")
    .select(body.action === "submit" ? SELECT_WITH_SERVICES : SELECT)
    .eq("id", body.id)
    .maybeSingle<{
      id: string;
      owner_id: string;
      status: string;
      services?: Array<{ serviceId: string; included: boolean; basePrice?: number | null }>;
    }>();

  if (fetchError) {
    return NextResponse.json({ error: fetchError.message }, { status: 500 });
  }
  if (!existing) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  /* FR5.3: the approvers chosen in AMC Settings, or the role permission
     when none are chosen. */
  const canApprove = canApproveAmc(
    await readAmcSettings(admin),
    profile.email,
    hasResourceAction(accessUser, ResourceType.AMC, ActionType.APPROVE),
  );
  const isOwner = existing.owner_id === profile.id;
  const now = new Date().toISOString();

  let update: Record<string, unknown>;
  let eventType: string;
  let siteVisitWarning: string | null = null;

  /* FR3.4, FR5.2, FR5.3: who may move it, and from where. */
  const legacyAction = body.action === "reject" ? "send_back" : body.action;
  if (body.action === "submit") {
    /* DEV-368: the owner or the team by role submits it for approval. */
    const teamSubmits = proposalRights(proposalViewerRoles(accessUser, canApprove), isOwner).act;
    const check = checkInternalTransition({ action: "submit", from: existing.status, isOwner: teamSubmits, canApprove });
    if (!check.ok) return NextResponse.json({ error: check.error }, { status: check.status });
    /* DEV-501: a rate above the rate card needs its reason. */
    const problem =
      submittableProblem(existing.services ?? []) ?? aboveCardProblem(existing.services ?? []) ?? (await submissionRateProblem(admin, existing.id));
    if (problem) return NextResponse.json({ error: problem }, { status: 400 });
    const submitConfig = await readAmcConfig(admin);
    /* BRD 5.7: the contract term, against the configured minimum, before it goes for approval. */
    const { data: dates } = await admin
      .from("amc_submissions")
      .select("customer, payment_plan, property_id, document_options")
      .eq("id", existing.id)
      .maybeSingle<{ customer: { startDate?: string; endDate?: string } | null; payment_plan?: string | null; property_id?: string | null; document_options?: { amendmentOf?: { contractId?: string } } | null }>();
    /* "Other payment plans" switched off in Approvals and payments: no custom plan, not only in the wizard (27 Nov 2026). */
    if (dates?.payment_plan === "custom" && !submitConfig.payments.customPlanAllowed) {
      return NextResponse.json({ error: "Custom payment plans are switched off in AMC configuration (Approvals and payments). Choose one of the standard plans." }, { status: 400 });
    }
    const term = dates?.customer?.startDate && dates.customer.endDate ? proposalTermMonths(dates.customer.startDate, dates.customer.endDate) : null;
    const termProblem = term !== null ? checkTerm(term, submitConfig.contracts) : null;
    if (termProblem) return NextResponse.json({ error: `${termProblem} This proposal runs ${term} months.` }, { status: 400 });
    /* BRD 5.2: the site visit a commercial proposal needs (flag or block, from configuration). */
    const visit = await siteVisitProblem(admin, existing.id, submitConfig);
    if (visit.block) return NextResponse.json({ error: visit.block }, { status: 409 });
    siteVisitWarning = visit.warning;
    /* Another live contract on the property for the same days (29 Nov 2026): said, not refused. */
    const overlap = overlapWarning(
      await overlappingContracts(admin, {
        propertyId: dates?.property_id ?? null,
        startDate: dates?.customer?.startDate,
        endDate: dates?.customer?.endDate,
        excludeSubmissionId: existing.id,
        /* A scope change's proposal sits beside (extra services) or replaces the contract it amends: not an overlap (30 Nov 2026). */
        excludeContractId: dates?.document_options?.amendmentOf?.contractId ?? null,
      }),
    );
    if (overlap) siteVisitWarning = [siteVisitWarning, overlap].filter(Boolean).join(" ");
    if (visit.warning) {
      await recordAmcAudit(admin, { entityType: "submission", entityId: existing.id, eventType: "site_visit_missing", actorId: profile.id, actorLabel, justification: visit.warning });
    }
  }

  /* Phase 5: the ladder. */
  try {
    const config = await readAmcConfig(admin);
    const actor = { id: profile.id, label: actorLabel };
    if (body.action === "submit") {
      const shared = await shareProposal(admin, body.id, actor, config);
      if (shared.migrated) {
        return NextResponse.json({
          submission: { id: body.id, status: shared.outcome === "pending" ? "awaiting_approval" : "approved" },
          outcome: shared,
          ...(siteVisitWarning ? { warning: siteVisitWarning } : {}),
        });
      }
    } else {
      const decided = await decideStep(
        admin,
        {
          submissionId: body.id,
          action: body.action === "approve" ? "approve" : body.action === "reject" ? "reject" : "return",
          comment: body.action === "approve" ? null : body.reason,
        },
        actor,
        canApprove,
        config,
      );
      if (decided.handled) return NextResponse.json({ submission: { id: body.id, status: decided.status }, outcome: decided });
    }
  } catch (ladderError) {
    if (ladderError instanceof ContractError) {
      return NextResponse.json({ error: ladderError.message }, { status: ladderError.status });
    }
    throw ladderError;
  }

  /* The single-approver flow (no ladder yet). */
  const check = checkInternalTransition({
    action: legacyAction,
    from: existing.status,
    isOwner,
    canApprove,
  });
  if (!check.ok) {
    return NextResponse.json({ error: check.error }, { status: check.status });
  }

  if (body.action === "submit") {
    /* FR2.12 on the server: the form checks this too, but a request can
       skip the form. */
    /* And, when the rate card priced it, every ticked line has a rate at an allowed frequency (BRD 5.3). */
    /* DEV-501: a rate above the rate card needs its reason. */
    const problem =
      submittableProblem(existing.services ?? []) ?? aboveCardProblem(existing.services ?? []) ?? (await submissionRateProblem(admin, existing.id));
    if (problem) {
      return NextResponse.json({ error: problem }, { status: 400 });
    }
    update = {
      status: "awaiting_approval",
      submitted_at: now,
      submitted_by: profile.id,
      /* Cleared so a resubmission does not still show the previous
         round's reason on the owner's screen. */
      sent_back_reason: null,
      decided_at: null,
      decided_by: null,
      /*
        The client asked for changes and this is the revised proposal. The
        link they have shows the old one, so it stops working now; the
        approved revision goes out with a new link. It also takes the
        current AMC Settings, like any proposal not yet sent (FR6.4).
      */
      ...(existing.status === "proposal_rejected"
        ? {
            proposal_token_hash: null,
            proposal_token_hint: null,
            proposal_token_expires_at: null,
            settings_snapshot: null,
            /* The client's answer was to the old version. */
            ...STALE_CLIENT_DECISION_FIELDS,
          }
        : {}),
    };
    eventType =
      existing.status === "proposal_rejected"
        ? "resubmitted_after_client_changes"
        : "submitted_for_approval";
  } else {
    update =
      body.action === "approve"
        ? {
            status: "approved",
            decided_at: now,
            decided_by: profile.id,
            sent_back_reason: null,
          }
        : {
            status: "sent_back",
            decided_at: now,
            decided_by: profile.id,
            sent_back_reason: body.action === "reject" ? `Rejected: ${body.reason}` : body.reason,
          };
    eventType = body.action === "approve" ? "approved" : body.action === "reject" ? "rejected_by_approver" : "sent_back";
  }

  const { data, error } = await admin
    .from("amc_submissions")
    .update({ ...update, updated_at: now })
    .eq("id", body.id)
    /*
      Re-asserts the status we validated against. Two approvers opening the
      queue at the same moment cannot both decide: the second update matches
      no row and is reported as a conflict rather than silently overwriting
      the first decision.
    */
    .eq("status", existing.status)
    .select(SELECT)
    .maybeSingle();

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
  if (!data) {
    return NextResponse.json(
      {
        error:
          "Someone else updated this proposal a moment ago. Reload and try again.",
      },
      { status: 409 },
    );
  }

  /* FR5.9 — every status change recorded with who, when and any reason. */
  await recordAmcAudit(admin, {
    entityType: "submission",
    entityId: body.id,
    eventType,
    actorId: profile.id,
    actorLabel,
    justification: body.action === "send_back" || body.action === "reject" ? body.reason : null,
    payload: { from: existing.status, to: update.status },
  });

  /* Approvers hear about a submission; the owner about the decision, with
     the reason when it was sent back. Best effort: never fails the step. */
  await notifyProposalEvent(admin, {
    event:
      body.action === "submit"
        ? "proposal_submitted"
        : body.action === "approve"
          ? "proposal_approved"
          : "proposal_sent_back",
    submissionId: body.id,
    actor: { id: profile.id, label: actorLabel },
    at: now,
    facts: body.action === "send_back" || body.action === "reject" ? { reason: body.reason } : {},
  });

  /* The partial row selected above; services are internal to the check. */
  const { services: _services, ...submission } = data as Record<string, unknown>;
  void _services;
  return NextResponse.json({ submission });
}
