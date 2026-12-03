import { NextResponse } from "next/server";

import { hasResourceAction } from "@/lib/role-permissions";
import { getAuthenticatedUserAccess } from "@/lib/server/user-access";
import { ContractError, loadContract } from "@/lib/server/amc/contracts";
import { readAmcSettings } from "@/lib/server/amc/settings";
import { createAdminServerClient } from "@/lib/supabase/supabase-helpers";
import { canUseAmc } from "@/components/dashboard/extensions/amc/amc-constants";
import { canApproveAmc } from "@/components/dashboard/extensions/amc/amc-settings";
import { ActionType, ResourceType } from "@/types/types";
import { canOperateContract, canReadContract, seesAllContracts, type AmcActor } from "@/lib/amc/access";

/**
 * Who may do what with AMC contracts. The same people as AMC proposals:
 *
 *   view          AMC users see contracts from their own proposals;
 *                 approvers (AMC Settings list, or AMC approve) see all
 *   activate      the proposal's owner, or an approver
 *   record usage  the proposal's owner, or an approver
 *   renew         the proposal's owner, or an approver
 *   cancel        approvers only
 *
 * BUSINESS DECISION REQUIRED: whether operations staff without AMC
 * proposal access should record usage. Until decided, usage follows the
 * proposal's owner and approvers.
 */
export type ContractGate =
  | {
      ok: true;
      admin: Awaited<ReturnType<typeof createAdminServerClient>>;
      userId: string;
      label: string | null;
      /** The signed-in account's email (FSM mapping is open to named accounts only). */
      email: string | null;
      /** AMC approver (Settings list or AMC Approve). */
      canApprove: boolean;
      /** The caller as lib/amc/access.ts rules need them. */
      actor: AmcActor;
      /** Lists and reports show every contract (approver or AMC Operations). */
      seesAll: boolean;
      /** AMC Payments (Phase 7): Finance sees every contract's payments; Approve = gate override, write-off. */
      payments: { view: boolean; create: boolean; edit: boolean; approve: boolean };
      /** AMC Visits (Phase 9): the board, assignment, confirmation; Approve = supervisor closure (Phase 10). */
      visits: { view: boolean; create: boolean; edit: boolean; approve: boolean };
      /** Any permission, e.g. an AMC page's own (as Snagging's per-page permissions). */
      can: (resource: ResourceType, action: ActionType) => boolean;
    }
  | { ok: false; response: NextResponse };

export async function requireContractAccess(): Promise<ContractGate> {
  const access = await getAuthenticatedUserAccess();
  if (!access.profile || !access.accessUser || access.profile.is_active === false) {
    return { ok: false, response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  }
  if (!canUseAmc(access.accessUser)) {
    return { ok: false, response: NextResponse.json({ error: "Forbidden" }, { status: 403 }) };
  }
  const admin = await createAdminServerClient();
  let canApprove = false;
  try {
    canApprove = canApproveAmc(
      await readAmcSettings(admin),
      access.profile.email,
      hasResourceAction(access.accessUser, ResourceType.AMC, ActionType.APPROVE),
    );
  } catch {
    canApprove = false;
  }
  const has = (action: ActionType) => hasResourceAction(access.accessUser, ResourceType.AMC_OPERATIONS, action);
  const actor: AmcActor = {
    userId: access.profile.id,
    canApprove,
    ops: { view: has(ActionType.VIEW), create: has(ActionType.CREATE), edit: has(ActionType.EDIT), approve: has(ActionType.APPROVE) },
    allowanceOverride: hasResourceAction(access.accessUser, ResourceType.AMC_ALLOWANCES, ActionType.APPROVE),
  };
  return {
    ok: true,
    admin,
    userId: access.profile.id,
    label: access.profile.full_name ?? access.profile.email ?? null,
    email: access.profile.email ?? null,
    canApprove,
    actor,
    seesAll: seesAllContracts(actor),
    payments: {
      view: hasResourceAction(access.accessUser, ResourceType.AMC_PAYMENTS, ActionType.VIEW),
      create: hasResourceAction(access.accessUser, ResourceType.AMC_PAYMENTS, ActionType.CREATE),
      edit: hasResourceAction(access.accessUser, ResourceType.AMC_PAYMENTS, ActionType.EDIT),
      approve: hasResourceAction(access.accessUser, ResourceType.AMC_PAYMENTS, ActionType.APPROVE),
    },
    visits: {
      view: hasResourceAction(access.accessUser, ResourceType.AMC_VISITS, ActionType.VIEW),
      create: hasResourceAction(access.accessUser, ResourceType.AMC_VISITS, ActionType.CREATE),
      edit: hasResourceAction(access.accessUser, ResourceType.AMC_VISITS, ActionType.EDIT),
      approve: hasResourceAction(access.accessUser, ResourceType.AMC_VISITS, ActionType.APPROVE),
    },
    can: (resource: ResourceType, action: ActionType) => hasResourceAction(access.accessUser, resource, action),
  };
}

/** Owner of the source proposal, an approver, or AMC Operations (Edit). */
export function canManage(gate: Extract<ContractGate, { ok: true }>, ownerId: string | null): boolean {
  return canOperateContract(gate.actor, ownerId);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Loads a contract for a route and checks the caller may work on it. Not
 * theirs reads as "not found", as for proposals.
 */
export async function requireManagedContract(
  gate: Extract<ContractGate, { ok: true }>,
  id: string,
  /* "read" lets AMC Operations (View) open it; anything that changes it is "write". */
  mode: "read" | "write" = "write",
) {
  const notFound = { ok: false as const, response: NextResponse.json({ error: "Contract not found." }, { status: 404 }) };
  if (!UUID.test(id)) return notFound;
  const loaded = await loadContract(gate.admin, id);
  /* Finance (AMC Payments View) reads any contract: the payments page links to them all. */
  const allowed =
    mode === "read"
      ? canReadContract(gate.actor, loaded.ownerId) || gate.payments.view
      : canOperateContract(gate.actor, loaded.ownerId);
  if (!allowed) return notFound;
  return { ok: true as const, ...loaded };
}

/** A ContractError becomes its own status; anything else is logged and a 500. */
export function contractErrorResponse(error: unknown, fallback: string): NextResponse {
  if (error instanceof ContractError) {
    return NextResponse.json({ error: error.message }, { status: error.status });
  }
  console.error(`AMC contracts: ${fallback}:`, error);
  return NextResponse.json({ error: fallback }, { status: 500 });
}
