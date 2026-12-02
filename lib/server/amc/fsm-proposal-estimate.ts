import type { SupabaseClient } from "@supabase/supabase-js";
import { after } from "next/server";

import { getAmcSettingsDefaults, mergeAmcSettings } from "@/components/dashboard/extensions/amc/amc-settings";
import {
  contractLineDescription,
  estimateReached,
  estimateStep,
  estimateSummary,
  estimateTransitions,
  revisionFields,
  type EstimateStep,
} from "@/lib/amc/fsm-proposal-estimate";
import { recordAmcAudit } from "@/lib/server/amc/audit";
import { serviceFor } from "@/lib/server/amc/fsm-work-orders";
import { readAmcSettings } from "@/lib/server/amc/settings";
import { fsmClientWritesReady, putClientInFsm } from "@/lib/server/snagging/fsm-clients";
import { SyncError, createEstimate, estimateAddress, quotationAddress, readEstimate, serviceTaxes, transition } from "@/lib/server/snagging/fsm-quotation-sync";
import { fsmGetRecord, getFsmAccessToken } from "@/lib/server/zoho/fsm-client";

/*
  The AMC proposal's FSM estimate and number (2 Dec 2026; rules in
  lib/amc/fsm-proposal-estimate.ts).

  ensureProposalFsmNumber runs when a proposal is shared, before anything is
  sent (the send route, and the share dialog first so the emailed PDF
  carries the number): the client is put into FSM, the version's estimate
  is made (or its revision), and the proposal takes the estimate's number.
  Once a version has its estimate, nothing more is made for it.

  syncProposalEstimateStatus moves the estimate along with the proposal:
  marked sent, approved or rejected. Queued after a send and after the
  client's answer.

  Off unless AMC_FSM_ESTIMATES=on and FSM takes writes: the proposal is then
  shared with its portal number, as before. When it is on and FSM refuses,
  the share stops with FSM's reason, so a number the client sees is never
  replaced later.
*/

type Admin = SupabaseClient;
type Row = Record<string, unknown>;
type Actor = { id: string | null; label: string | null };

export type ProposalNumberResult =
  | { ok: true; state: "kept" | "created" | "revised"; number: string; changed: boolean; previousNumber: string | null }
  | { ok: false; state: "off" | "not_migrated" | "no_client" | "busy" | "failed"; message: string };

const LOCK_MS = 2 * 60_000;
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const missingColumn = (e: { code?: string; message?: string } | null) => Boolean(e) && (e!.code === "42703" || e!.code === "PGRST204" || /fsm_estimate|portal_number/.test(e!.message ?? ""));

export function amcFsmEstimatesEnabled(): boolean {
  return (process.env.AMC_FSM_ESTIMATES ?? "").trim().toLowerCase() === "on";
}

/** Whether a share should wait for FSM's number: switched on, and FSM takes writes. */
export async function proposalFsmNumbersOn(admin: Admin): Promise<boolean> {
  return amcFsmEstimatesEnabled() && (await fsmClientWritesReady(admin));
}

/* ------------------------------------------------------------------ */
/* The number                                                          */
/* ------------------------------------------------------------------ */

export async function ensureProposalFsmNumber(admin: Admin, submissionId: string, actor: Actor): Promise<ProposalNumberResult> {
  if (!(await proposalFsmNumbersOn(admin))) return { ok: false, state: "off", message: "Proposal numbers from Zoho FSM are switched off (AMC_FSM_ESTIMATES), or FSM is read-only." };

  /* One at a time: two sends at once must not make two estimates. */
  const now = new Date();
  const { data: claimed, error: claimError } = await admin
    .from("amc_submissions")
    .update({ fsm_estimate_lock_until: new Date(now.getTime() + LOCK_MS).toISOString() })
    .eq("id", submissionId)
    .or(`fsm_estimate_lock_until.is.null,fsm_estimate_lock_until.lt.${now.toISOString()}`)
    .select("id");
  if (claimError) {
    if (missingColumn(claimError)) return { ok: false, state: "not_migrated", message: "Proposal numbers from FSM need migration 20261202100000." };
    return { ok: false, state: "failed", message: claimError.message };
  }
  if (!claimed?.length) return { ok: false, state: "busy", message: "This proposal is getting its number from Zoho FSM in another tab. Try again in a moment." };

  let result: ProposalNumberResult;
  try {
    result = await numberOnce(admin, submissionId, actor);
  } catch (e) {
    result = { ok: false, state: "failed", message: e instanceof SyncError || e instanceof Error ? e.message : "Zoho FSM did not answer." };
  }
  await admin
    .from("amc_submissions")
    .update({
      fsm_estimate_lock_until: null,
      ...(result.ok ? (result.state === "kept" ? {} : { fsm_estimate_error: null, fsm_estimate_synced_at: new Date().toISOString() }) : result.state === "failed" || result.state === "no_client" ? { fsm_estimate_error: result.message.slice(0, 500) } : {}),
    })
    .eq("id", submissionId);
  if (result.ok ? result.state !== "kept" : result.state === "failed" || result.state === "no_client") {
    await recordAmcAudit(admin, {
      entityType: "submission",
      entityId: submissionId,
      eventType: result.ok ? `proposal_fsm_estimate_${result.state}` : "proposal_fsm_estimate_failed",
      actorId: actor.id,
      actorLabel: actor.label,
      payload: result.ok ? { number: result.number, previousNumber: result.previousNumber } : { state: result.state, message: result.message },
    }).catch(() => undefined);
  }
  return result;
}

async function numberOnce(admin: Admin, submissionId: string, actor: Actor): Promise<ProposalNumberResult> {
  const { data: row, error } = await admin.from("amc_submissions").select("*").eq("id", submissionId).maybeSingle<Row>();
  if (error) return { ok: false, state: "failed", message: error.message };
  if (!row) return { ok: false, state: "failed", message: "Proposal not found." };
  const versionNo = Number(row.current_version ?? 1);
  const number = String(row.proposal_number ?? "");
  const step = estimateStep({
    fsmEstimateId: str(row.fsm_estimate_id),
    fsmEstimateNumber: str(row.fsm_estimate_number),
    fsmEstimateVersion: row.fsm_estimate_version === null || row.fsm_estimate_version === undefined ? null : Number(row.fsm_estimate_version),
    fsmRootRef: str(row.fsm_root_ref),
    currentVersion: versionNo,
  });
  if (step.action === "keep") return { ok: true, state: "kept", number, changed: false, previousNumber: null };

  const clientId = str(row.customer_id);
  if (!clientId) return { ok: false, state: "no_client", message: "The proposal has no client in the portal, so Zoho FSM cannot give it a number. Pick the client on the proposal, then share it." };
  const put = await putClientInFsm(admin, clientId, actor.id);
  if (!("contactId" in put)) return { ok: false, state: put.state === "off" ? "off" : "no_client", message: `The client could not be put into Zoho FSM: ${put.message}` };
  const contactId = put.contactId;

  const token = await getFsmAccessToken(admin);
  const contact = (await fsmGetRecord<Row>(token, "Contacts", contactId)).record ?? null;
  const address = await quotationAddress(admin, token, contactId, str(row.property_id), actor.id).catch(() => null);
  const line = await contractLine(admin, token, row, versionNo);
  if ("error" in line) return { ok: false, state: "failed", message: line.error };

  const portalNumber = str(row.portal_number) ?? number;
  const property = (row.property ?? {}) as Row;
  const where = str(property.propertyDetail) ?? str(property.propertyAddress);
  const body = {
    data: [
      {
        Summary: estimateSummary({ portalNumber, versionNo, where }),
        Contact: contactId,
        ...((contact?.Company as Row | null)?.id ? { Company: String((contact!.Company as Row).id) } : {}),
        ...(contact?.Email ? { Email: contact.Email } : {}),
        /* FSM requires a phone on an estimate; a contact may hold it in either field. */
        ...(contact?.Phone || contact?.Mobile ? { Phone: contact.Phone ?? contact.Mobile } : {}),
        ...(contact?.Mobile ? { Mobile: contact.Mobile } : {}),
        Service_Address: estimateAddress((address ?? contact?.Service_Address) as Row | null, "Service"),
        Billing_Address: estimateAddress((contact?.Billing_Address ?? address ?? contact?.Service_Address) as Row | null, "Billing"),
        ...((address as Row | null)?.Territory && ((address as Row).Territory as Row).id ? { Territory: String(((address as Row).Territory as Row).id) } : {}),
        Service_Line_Items: [line.line],
        ...revisionFields(step),
      },
    ],
  };

  /* A version shared after the last one went out: the earlier estimate is cancelled, as Snagging does. */
  if (step.action === "revise") await cancelEarlier(admin, token, submissionId, step, actor);
  const created = await createEstimate(token, body);
  const fsmNumber = created.number;
  if (!fsmNumber) return { ok: false, state: "failed", message: `Zoho FSM made estimate ${created.id} but gave no number back. Try again; it is not made twice.` };

  /*
    A version the client already holds (shared before numbers came from FSM,
    and now sent again) keeps its number: FSM gets the estimate, the client
    keeps the number they have. Its next version takes FSM's.
  */
  const adopt = !(step.action === "create" && row.status === "proposal_sent");
  const customer = { ...((row.customer ?? {}) as Row), proposalNumber: fsmNumber };
  const { error: saveError } = await admin
    .from("amc_submissions")
    .update({
      fsm_estimate_id: created.id,
      fsm_estimate_number: fsmNumber,
      fsm_estimate_version: versionNo,
      fsm_estimate_status: created.status,
      ...(step.action === "create" ? { fsm_root_ref: `${created.id}_${fsmNumber}` } : {}),
      /* The number the documents print is kept in both places (20260916105000). */
      ...(adopt ? { portal_number: portalNumber, proposal_number: fsmNumber, customer } : {}),
      updated_at: new Date().toISOString(),
    })
    .eq("id", submissionId);
  if (saveError) {
    /* The estimate is in FSM; recorded so the next try does not make another. */
    await admin.from("amc_submissions").update({ fsm_estimate_id: created.id, fsm_estimate_number: fsmNumber, fsm_estimate_version: versionNo }).eq("id", submissionId);
    return { ok: false, state: "failed", message: `Zoho FSM made estimate ${fsmNumber}, but the proposal could not take its number: ${saveError.message}` };
  }
  return { ok: true, state: step.action === "create" ? "created" : "revised", number: adopt ? fsmNumber : number, changed: adopt && fsmNumber !== number, previousNumber: number };
}

/**
 * The estimate's one line: the year's fee excl. VAT under the AMC contract
 * service, with 5% VAT so FSM's total matches the proposal's. The service:
 * AMC_FSM_CONTRACT_SERVICE_ID, else FSM's "AMC - Planned Preventive
 * Maintenance". A service without the standard rate borrows it from the
 * additional work service (FSM refuses lines with no tax).
 */
async function contractLine(admin: Admin, token: string, row: Row, versionNo: number): Promise<{ line: Row } | { error: string }> {
  const service = process.env.AMC_FSM_CONTRACT_SERVICE_ID?.trim() || (await serviceFor(admin, token, null, "ppm"));
  if (!service) return { error: "Zoho FSM has no service for the AMC contract line. Set AMC_FSM_CONTRACT_SERVICE_ID to the FSM service to use." };
  /*
    FSM's service record gives the tax's id and name ("Standard Rate"), not
    its percentage (read 2 Dec 2026): every share was refused while this
    asked for Tax_Percentage 5. A Zero Rate or exempt tax is never taken.
  */
  const standard = (tax: Row | null | undefined) =>
    tax && tax.Tax_Id && (tax.Tax_Percentage != null ? Number(tax.Tax_Percentage) === 5 : /standard/i.test(String(tax.Tax_Name ?? ""))) ? tax : null;
  let tax = standard((await serviceTaxes(token, { inspection: service })).get(service));
  if (!tax) {
    const fallback = await serviceFor(admin, token, null, "additional_work");
    if (fallback) tax = standard((await serviceTaxes(token, { inspection: fallback })).get(fallback));
  }
  if (!tax) return { error: "No FSM service carries the 5% VAT for the AMC contract line. Give the contract service the Standard Rate tax in FSM." };

  const settings = mergeAmcSettings(getAmcSettingsDefaults(), (row.settings_snapshot ?? (await readAmcSettings(admin))) as Parameters<typeof mergeAmcSettings>[1]);
  const services = ((row.services ?? []) as Array<{ serviceId: string; included?: boolean }>)
    .filter((s) => s.included !== false)
    .map((s) => settings.services.find((d) => d.id === s.serviceId)?.label ?? s.serviceId);
  const customer = (row.customer ?? {}) as Row;
  return {
    line: {
      Service: service,
      Description: contractLineDescription({ services, startDate: str(customer.startDate), endDate: str(customer.endDate), versionNo }),
      Quantity: 1,
      List_Price: Math.round(Number(row.final_price ?? 0) * 100) / 100,
      Sequence: 1,
      Tax: { Tax_Id: tax.Tax_Id, Tax_Name: tax.Tax_Name ?? null, Tax_Percentage: 5, Tax_Exemption_Id: null, Tax_Exemption_Code: null },
    },
  };
}

async function cancelEarlier(admin: Admin, token: string, submissionId: string, step: Extract<EstimateStep, { action: "revise" }>, actor: Actor): Promise<void> {
  const current = await readEstimate(token, step.previous.id);
  if (!current || /cancel|reject/i.test(String(current.Status ?? ""))) return;
  const done = await transition(token, step.previous.id, "cancel", "A new version of the AMC proposal was shared from the portal; replaced by a revised estimate.");
  if (!done.done) {
    await recordAmcAudit(admin, {
      entityType: "submission",
      entityId: submissionId,
      eventType: "proposal_fsm_estimate_not_cancelled",
      actorId: actor.id,
      actorLabel: actor.label,
      payload: { estimate: step.previous.ref, reason: done.reason ?? null },
    }).catch(() => undefined);
  }
}

/* ------------------------------------------------------------------ */
/* The estimate's status                                               */
/* ------------------------------------------------------------------ */

/** The estimate marked sent, approved or rejected as the proposal is. Never throws. */
export async function syncProposalEstimateStatus(admin: Admin, submissionId: string): Promise<{ ok: boolean; message: string }> {
  try {
    if (!(await proposalFsmNumbersOn(admin))) return { ok: false, message: "off" };
    const { data: row, error } = await admin.from("amc_submissions").select("status, fsm_estimate_id, fsm_estimate_status, client_rejected_reason").eq("id", submissionId).maybeSingle<Row>();
    if (error || !row || !str(row.fsm_estimate_id)) return { ok: false, message: error?.message ?? "No FSM estimate." };
    const estimateId = String(row.fsm_estimate_id);
    const steps = estimateTransitions(String(row.status ?? ""));
    if (!steps.length) return { ok: true, message: "Nothing to move." };
    const token = await getFsmAccessToken(admin);
    let status = str((await readEstimate(token, estimateId))?.Status) ?? str(row.fsm_estimate_status);
    for (const step of steps) {
      if (estimateReached(status, step)) continue;
      const notes = step === "reject" ? (str(row.client_rejected_reason) ?? "Rejected by the client") : step === "approve" ? "Approved by the client (AMC proposal in the portal)" : null;
      const done = await transition(token, estimateId, step, notes);
      if (!done.done) {
        await admin.from("amc_submissions").update({ fsm_estimate_error: `Estimate not marked ${step.replace(/_/g, " ")} in FSM: ${done.reason ?? "refused"}`.slice(0, 500) }).eq("id", submissionId);
        return { ok: false, message: done.reason ?? "FSM refused" };
      }
      status = str((await readEstimate(token, estimateId))?.Status) ?? status;
    }
    await admin.from("amc_submissions").update({ fsm_estimate_status: status, fsm_estimate_synced_at: new Date().toISOString(), fsm_estimate_error: null }).eq("id", submissionId);
    return { ok: true, message: status ?? "" };
  } catch (e) {
    const message = e instanceof Error ? e.message : "Zoho FSM did not answer.";
    await admin.from("amc_submissions").update({ fsm_estimate_error: message.slice(0, 500) }).eq("id", submissionId).then(() => undefined, () => undefined);
    return { ok: false, message };
  }
}

/** After the caller has answered: a send or the client's answer never waits on FSM. */
export function queueProposalEstimateStatus(admin: Admin, submissionId: string): void {
  if (!amcFsmEstimatesEnabled()) return;
  const run = () =>
    syncProposalEstimateStatus(admin, submissionId).then(
      () => undefined,
      (e) => console.error(`[amc] FSM estimate status for ${submissionId} failed:`, e instanceof Error ? e.message : e),
    );
  try {
    after(run);
  } catch {
    void run();
  }
}

/* ------------------------------------------------------------------ */
/* For the proposal page                                               */
/* ------------------------------------------------------------------ */

export interface ProposalEstimateView {
  enabled: boolean;
  portalNumber: string | null;
  estimateId: string | null;
  estimateNumber: string | null;
  estimateVersion: number | null;
  status: string | null;
  syncedAt: string | null;
  error: string | null;
}

/** The proposal's FSM estimate as stored; null before migration 20261202100000. Never throws. */
export async function readProposalEstimate(admin: Admin, submissionId: string): Promise<ProposalEstimateView | null> {
  try {
    const { data, error } = await admin
      .from("amc_submissions")
      .select("portal_number, fsm_estimate_id, fsm_estimate_number, fsm_estimate_version, fsm_estimate_status, fsm_estimate_synced_at, fsm_estimate_error")
      .eq("id", submissionId)
      .maybeSingle<Row>();
    if (error || !data) return null;
    return {
      enabled: amcFsmEstimatesEnabled(),
      portalNumber: str(data.portal_number),
      estimateId: str(data.fsm_estimate_id),
      estimateNumber: str(data.fsm_estimate_number),
      estimateVersion: typeof data.fsm_estimate_version === "number" ? data.fsm_estimate_version : null,
      status: str(data.fsm_estimate_status),
      syncedAt: str(data.fsm_estimate_synced_at),
      error: str(data.fsm_estimate_error),
    };
  } catch {
    return null;
  }
}
