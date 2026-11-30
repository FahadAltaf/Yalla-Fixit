import { NextRequest, NextResponse } from "next/server";
import { canCorrectUsage, canOperateContract, canRecordUsage } from "@/lib/amc/access";

import {
  describeUsage,
  entitlementState,
  expiryLabel,
  isConsumable,
  remainingQuantity,
  summarizeContract,
  todayInDubai,
  usagePercent,
} from "@/lib/amc/contracts";
import { signedCommitments } from "@/lib/amc/commitments";
import { slaDefinitionsFrom } from "@/lib/amc/sla";
import { readAmcConfig } from "@/lib/server/amc/config";
import {
  contractErrorResponse,
  requireContractAccess,
  requireManagedContract,
} from "@/lib/server/amc/contract-access";
import { usageStats } from "@/lib/server/amc/contract-operations";
import { listSignatories } from "@/lib/server/amc/contract-lifecycle";
import { applyDueAmendments, scheduledEnding } from "@/lib/server/amc/amendments";
import { renewalProposalBlocks } from "@/lib/amc/renewal";
import { setContractStatus } from "@/lib/server/amc/contract-state";
import { cancelVisitsFrom } from "@/lib/server/amc/renewals";
import { AWAITING_SIGNATURE, PRE_ACTIVATION, canSignInternally, type ContractStatus } from "@/lib/amc/contract-lifecycle";

import { overlappingContracts } from "@/lib/server/amc/contract-overlaps";
/**
 * One AMC contract: summary, coverage, commercial values, account
 * managers, service levels, the source proposal and the audit trail. The
 * usage history, renewal and reminders load from their own endpoints.
 * Visible to the proposal's owner and to approvers, as the proposal is.
 */
export async function GET(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const gate = await requireContractAccess();
  if (!gate.ok) return gate.response;
  const { id } = await ctx.params;

  try {
    let loaded = await requireManagedContract(gate, id, "read");
    if (!loaded.ok) return loaded.response;
    const today = todayInDubai();
    /*
      A dated change whose day has come (a hold, resume, property change or
      transfer), and a hold whose "until" has come (30 Nov 2026): carried
      out on opening, as a scheduled ending is, so they never wait on the
      daily job.
    */
    const due = await applyDueAmendments(gate.admin, await readAmcConfig(gate.admin), { contractId: id }).catch(() => null);
    if (due && (due.applied || due.resumed)) {
      loaded = await requireManagedContract(gate, id, "read");
      if (!loaded.ok) return loaded.response;
    }
    /*
      A scheduled ending (early termination, or a contract replaced by a new
      one), 24 Nov 2026. When its day has come it is carried out on opening,
      so it never waits on the daily job (not running on live yet).
    */
    const ending = await scheduledEnding(gate.admin, id);
    if (ending && ending.effectiveOn <= today && (loaded.contract.status === "active" || loaded.contract.status === "on_hold")) {
      const reason = `Terminated on notice of ${ending.noticeOn ?? "—"}`;
      await setContractStatus(gate.admin, id, loaded.contract.status, "terminated", { status_reason: reason }, { id: null, label: "AMC" }, "Early termination took effect");
      await cancelVisitsFrom(gate.admin, id, ending.effectiveOn, "Contract terminated");
      loaded = await requireManagedContract(gate, id, "read");
      if (!loaded.ok) return loaded.response;
    }
    const { contract, entitlements } = loaded;
    /* Still running, with its last day set. */
    const endingSoon = ending && (contract.status === "active" || contract.status === "on_hold") ? ending : null;

    const [stats, auditResult, sourceResult, renewalResult, snapshotResult, signing] = await Promise.all([
      usageStats(gate.admin, id),
      gate.admin
        .from("amc_audit_events")
        .select("id, event_type, actor_label, justification, payload, created_at")
        .eq("entity_type", "contract")
        .eq("entity_id", id)
        .order("created_at", { ascending: false })
        .limit(200),
      gate.admin
        .from("amc_submissions")
        .select("id, proposal_number, status, signed_at, signed_by_name, proposal_sent_at, contract_sent_at")
        .eq("id", contract.submissionId)
        .maybeSingle(),
      gate.admin
        .from("amc_submissions")
        .select("id, status")
        .eq("renewal_of_contract_id", id)
        .limit(1)
        .maybeSingle<{ id: string; status: string }>(),
      gate.admin.from("amc_contracts").select("contract_settings_snapshot").eq("id", id).maybeSingle(),
      /* Phase 6: the signatories, in order. */
      listSignatories(gate.admin, id).catch(() => ({ signatories: [], migrated: false })),
    ]);

    const summary = { ...summarizeContract(entitlements), ...stats };
    /* What the signed wording promises (support line, response times), from
       the contract's own frozen settings, never from today's AMC Settings. */
    const commitments = signedCommitments(
      (snapshotResult.data as { contract_settings_snapshot?: Parameters<typeof signedCommitments>[0] } | null)
        ?.contract_settings_snapshot,
      entitlements.map((e) => e.serviceId),
    );
    /* Service levels for the call-out services on this contract: the target
       only. Whether a call-out met it is unknown until FSM sends request
       and arrival times. */
    const slaDefinitions = slaDefinitionsFrom((await readAmcConfig(gate.admin)).sla);
    const sla = [...new Set(entitlements.map((e) => e.callOutClass).filter((c) => c !== null))].map((c) => ({
      ...slaDefinitions[c],
      state: "unknown" as const,
    }));
    const inForce = contract.displayStatus === "active" || contract.displayStatus === "expiring";

    /* Other live contracts on the property for the same days (29 Nov 2026): shown before activating. */
    const { data: propertyRow } = await gate.admin.from("amc_contracts").select("property_id").eq("id", id).maybeSingle<{ property_id: string | null }>();
    const overlaps = await overlappingContracts(gate.admin, { propertyId: propertyRow?.property_id ?? null, startDate: contract.startDate, endDate: contract.endDate, excludeContractId: id });
    return NextResponse.json({
      contract,
      overlaps,
      ending: endingSoon,
      expiryLabel: expiryLabel(contract, today),
      summary,
      entitlements: entitlements.map((e) => ({
        ...e,
        remainingQuantity: remainingQuantity(e),
        usagePercent: usagePercent(e),
        usageLabel: describeUsage(e),
        consumable: isConsumable(e),
        state: entitlementState(e, contract.displayStatus),
      })),
      sla,
      commitments,
      audit: (auditResult.data ?? []).map((row) => ({
        id: String(row.id),
        type: String(row.event_type),
        actor: (row.actor_label as string | null) ?? null,
        note: (row.justification as string | null) ?? null,
        payload: (row.payload as Record<string, unknown> | null) ?? null,
        at: String(row.created_at),
      })),
      source: sourceResult.data ?? null,
      signatories: signing.signatories,
      permissions: {
        /* Phase 6 lifecycle (lib/amc/contract-lifecycle.ts). */
        canSign:
          AWAITING_SIGNATURE.includes(contract.status as ContractStatus) &&
          !!canSignInternally(
            signing.signatories.map((s) => ({ id: s.id, party: s.party, sign_order: s.signOrder, status: s.status, user_id: s.userId })),
            gate.userId,
          ),
        canRecordScan: AWAITING_SIGNATURE.includes(contract.status as ContractStatus) && canOperateContract(gate.actor, loaded.ownerId),
        /* A contract waiting for its first payment is past activation: it starts when the payment is in. */
        canActivate: contract.status === "signed" && canOperateContract(gate.actor, loaded.ownerId),
        canEditTerms: PRE_ACTIVATION.includes(contract.status as ContractStatus) && canOperateContract(gate.actor, loaded.ownerId),
        /* Ending on a set day (24 Nov 2026): no hold, no second ending, no renewal. */
        canHold: !endingSoon && (contract.status === "active" || contract.status === "on_hold") && canOperateContract(gate.actor, loaded.ownerId),
        canTerminate: !endingSoon && gate.canApprove && (contract.status === "active" || contract.status === "on_hold"),
        canCallOff: gate.canApprove && PRE_ACTIVATION.includes(contract.status as ContractStatus),
        /* Usage can be recorded only while the contract is in force; the
           server also checks the usage date against the period. */
        canRecordUsage: contract.status === "active" && inForce && canRecordUsage(gate.actor, loaded.ownerId),
        /* Correcting the record is allowed whatever the state, to whoever may correct. */
        canCorrect: canCorrectUsage(gate.actor, loaded.ownerId),
        canCancel: !endingSoon && gate.canApprove && contract.status === "active",
        canRenew: !endingSoon && canOperateContract(gate.actor, loaded.ownerId) && contract.status !== "cancelled" && !contract.renewedByContractId && !renewalProposalBlocks(renewalResult.data?.status),
        /* Phase 8: the PPM schedule is changed by those who operate the contract, while it is active or on hold. */
        canSchedule: (contract.status === "active" || contract.status === "on_hold") && canOperateContract(gate.actor, loaded.ownerId),
        /* Phase 7 payments: Finance (AMC Payments) on any contract; the owner records what came in. */
        payments: {
          canView: gate.payments.view || canOperateContract(gate.actor, loaded.ownerId),
          canRecord: gate.payments.create || gate.payments.edit || canOperateContract(gate.actor, loaded.ownerId),
          canEdit: gate.payments.edit,
          canApprove: gate.payments.approve,
        },
      },
    });
  } catch (error) {
    return contractErrorResponse(error, "Could not load the contract");
  }
}
