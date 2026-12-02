import type { SupabaseClient } from "@supabase/supabase-js";

import type { ContractStatus } from "@/lib/amc/contract-lifecycle";
import { recordLifecycleChange } from "@/lib/server/amc/client-profile";
import { ContractError } from "@/lib/server/amc/contracts";
import { recordStatusChange } from "@/lib/server/amc/status-history";

/**
 * The two contract moves both the lifecycle (signing, activation) and the
 * payments (the initial payment gate) make, kept here so neither module
 * imports the other.
 */

type Admin = SupabaseClient;
type Row = Record<string, unknown>;
type Actor = { id: string | null; label: string | null };

/**
 * Moves a contract from one status to another, only if it is still in the
 * first: two people acting at once cannot both win. Recorded in the status
 * history with who and why.
 */
export async function setContractStatus(
  admin: Admin,
  contractId: string,
  from: string,
  to: ContractStatus,
  extra: Row,
  actor: Actor,
  reason: string | null,
) {
  const now = new Date().toISOString();
  const { data, error } = await admin
    .from("amc_contracts")
    .update({ status: to, status_changed_at: now, updated_at: now, ...extra })
    .eq("id", contractId)
    .eq("status", from)
    .select("id");
  if (error) throw new ContractError(error.message, error.code === "23514" ? 409 : 500);
  if (!data?.length) throw new ContractError("Someone else changed this contract a moment ago. Reload it.", 409);
  await recordStatusChange(admin, { entityType: "contract", entityId: contractId, from, to, reason, actor: { id: actor.id, label: actor.label } });
  if (to === "signed" || to === "pending_initial_payment" || to === "active") await markEnquiryWon(admin, contractId, actor);
  /* Its slot on the FSM client follows the status and dates (1 Dec 2026, DEV-377); after the answer, never failing it. */
  try {
    const { queueContractSlotSync } = await import("@/lib/server/amc/fsm-contract-slot");
    queueContractSlotSync(admin, contractId, actor);
  } catch {
    /* FSM is optional here. */
  }
}

/**
 * The enquiry behind the contract is Won once the contract is signed (29
 * Nov 2026, Sami: ENQ-2026-0002 stayed at Proposal Preparation after its
 * contract was active, and Reports showed 0 won). Not when the enquiry is
 * already Won or Lost. Best effort: the contract stands either way.
 */
async function markEnquiryWon(admin: Admin, contractId: string, actor: Actor) {
  try {
    const { data: c } = await admin.from("amc_contracts").select("submission_id, contract_number").eq("id", contractId).maybeSingle<Row>();
    const submissionId = c?.submission_id ? String(c.submission_id) : null;
    if (!submissionId) return;
    const { data: s } = await admin.from("amc_submissions").select("enquiry_id").eq("id", submissionId).maybeSingle<Row>();
    let q = admin.from("amc_enquiries").select("id, stage").limit(1);
    q = s?.enquiry_id ? q.eq("id", String(s.enquiry_id)) : q.eq("submission_id", submissionId);
    const { data: rows, error } = await q;
    if (error) return;
    const e = (rows ?? [])[0] as Row | undefined;
    if (!e || e.stage === "Won" || e.stage === "Lost") return;
    const now = new Date().toISOString();
    const { data: moved } = await admin
      .from("amc_enquiries")
      .update({ stage: "Won", stage_changed_at: now, last_activity_at: now, updated_at: now })
      .eq("id", String(e.id))
      .eq("stage", String(e.stage))
      .select("id");
    if (moved?.length) {
      await recordStatusChange(admin, {
        entityType: "enquiry",
        entityId: String(e.id),
        from: String(e.stage),
        to: "Won",
        reason: `Contract ${String(c?.contract_number ?? "")} signed`.trim(),
        actor: { id: actor.id, label: actor.label },
      });
    }
  } catch (err) {
    console.error("[amc:contract-state] enquiry not marked won:", err instanceof Error ? err.message : err);
  }
}

/**
 * The prospect becomes a client (BRD 5.9: "on signing and first payment"):
 * once the first instalment is received, or the gate is opened on agreed
 * credit terms. Lifecycle lives on the client's AMC profile
 * (20261007170000); a client with none reads as a client already.
 */
export async function prospectBecomesClient(admin: Admin, customerId: unknown, actor: Actor, reason: string) {
  if (typeof customerId !== "string" || !customerId) return;
  const { data } = await admin.from("amc_client_profiles").select("lifecycle").eq("client_id", customerId).maybeSingle<Row>();
  if (!data || data.lifecycle === "client") return;
  const { error } = await admin
    .from("amc_client_profiles")
    .update({ lifecycle: "client", updated_at: new Date().toISOString() })
    .eq("client_id", customerId);
  if (error) return;
  await recordLifecycleChange(admin, customerId, String(data.lifecycle ?? "prospect"), "client", { id: actor.id ?? "", label: actor.label }, reason);
}
