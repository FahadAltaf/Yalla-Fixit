import type { SupabaseClient } from "@supabase/supabase-js";
import { after } from "next/server";

import { pickSlot, slotFields, type SlotRecord } from "@/lib/amc/fsm-contract-slot";
import { recordAmcAudit } from "@/lib/server/amc/audit";
import { fsmClientWritesReady } from "@/lib/server/snagging/fsm-clients";
import { fsmFetch, fsmGetRecord, getFsmAccessToken } from "@/lib/server/zoho/fsm-client";
import { fsmMessage } from "@/lib/server/zoho/fsm-contacts";

/*
  The contract in its slot on the FSM client (1 Dec 2026; rules in
  lib/amc/fsm-contract-slot.ts). Written on signing, once the client is in
  FSM, and again whenever the contract's status, end or renewal outcome
  changes, so FSM always shows it as the portal has it. A company client's
  slots are on its Company, anyone else's on the Contact. Never throws: the
  outcome is recorded on the contract's audit trail.
*/

type Admin = SupabaseClient;
type Row = Record<string, unknown>;
type Actor = { id: string | null; label: string | null };

export type ContractSlotResult =
  | { ok: true; state: "written"; record: SlotRecord; recordId: string; slot: number }
  | { ok: false; state: "off" | "no_client" | "no_number" | "full" | "failed"; message: string };

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

export async function syncContractSlot(admin: Admin, contractId: string, actor: Actor): Promise<ContractSlotResult> {
  let result: ContractSlotResult;
  try {
    result = await writeSlot(admin, contractId);
  } catch (e) {
    result = { ok: false, state: "failed", message: e instanceof Error ? e.message : "Zoho FSM did not answer." };
  }
  /* Quiet when FSM is not taking changes or the contract has no FSM client yet: that is the setup, not a fault. */
  if (result.ok || (result.state !== "off" && result.state !== "no_client")) {
    await recordAmcAudit(admin, {
      entityType: "contract",
      entityId: contractId,
      eventType: "fsm_contract_slot",
      actorId: actor.id,
      actorLabel: actor.label,
      payload: result.ok ? { record: result.record, recordId: result.recordId, slot: result.slot } : { state: result.state, message: result.message },
    }).catch(() => undefined);
  }
  return result;
}

async function writeSlot(admin: Admin, contractId: string): Promise<ContractSlotResult> {
  if (!(await fsmClientWritesReady(admin))) return { ok: false, state: "off", message: "Zoho FSM is not taking changes from the portal." };
  const { data: c, error } = await admin
    .from("amc_contracts")
    .select("contract_number, status, start_date, end_date, termination_effective_on, grand_total, renewal_outcome, fsm_contact_id")
    .eq("id", contractId)
    .maybeSingle<Row>();
  if (error || !c) return { ok: false, state: "failed", message: error?.message ?? "Contract not found." };
  const number = str(c.contract_number);
  if (!number) return { ok: false, state: "no_number", message: "The contract has no contract number yet." };
  const contactId = str(c.fsm_contact_id);
  if (!contactId) return { ok: false, state: "no_client", message: "The contract's client is not in Zoho FSM yet." };

  const token = await getFsmAccessToken(admin);
  const contact = await fsmGetRecord<Row>(token, "Contacts", contactId);
  if (!contact.ok || !contact.record) return { ok: false, state: "failed", message: fsmMessage(contact.json, contact.status) };
  const company = contact.record.Company as { id?: string } | null | undefined;
  const kind: SlotRecord = company?.id ? "Companies" : "Contacts";
  const recordId = company?.id ? String(company.id) : contactId;
  const target = kind === "Companies" ? await fsmGetRecord<Row>(token, "Companies", recordId) : contact;
  if (!target.ok || !target.record) return { ok: false, state: "failed", message: fsmMessage(target.json, target.status) };

  const slot = pickSlot(target.record, number, kind);
  if (!slot) {
    return { ok: false, state: "full", message: `All contract slots on the FSM ${kind === "Companies" ? "company" : "contact"} hold other contracts. Clear an ended one in FSM, then sync again.` };
  }
  const fields = {
    ...slotFields(slot, {
      number,
      status: String(c.status ?? ""),
      startDate: str(c.start_date)?.slice(0, 10) ?? null,
      endDate: str(c.end_date)?.slice(0, 10) ?? null,
      terminationEffectiveOn: str(c.termination_effective_on)?.slice(0, 10) ?? null,
      grandTotal: Number(c.grand_total ?? 0),
      renewalOutcome: str(c.renewal_outcome),
    }),
    /* The client is an AMC client in FSM's own terms. */
    ...(kind === "Companies" ? { Contract_Type__C: "AMC" } : { Client_Type__C: "AMC" }),
  };
  const res = await fsmFetch(token, `/${kind}/${encodeURIComponent(recordId)}`, { method: "PUT", body: JSON.stringify({ data: [fields] }) });
  if (!res.ok) return { ok: false, state: "failed", message: fsmMessage(res.json, res.status) };
  return { ok: true, state: "written", record: kind, recordId, slot };
}

/** After the caller has answered, so a change is never slowed or failed by FSM. */
export function queueContractSlotSync(admin: Admin, contractId: string, actor: Actor): void {
  const run = () =>
    syncContractSlot(admin, contractId, actor).then(
      () => undefined,
      (e) => console.error(`[amc] FSM contract slot for ${contractId} failed:`, e instanceof Error ? e.message : e),
    );
  try {
    after(run);
  } catch {
    void run();
  }
}
