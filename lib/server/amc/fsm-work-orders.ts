import type { SupabaseClient } from "@supabase/supabase-js";
import { after } from "next/server";

import {
  DONE_VISIT_STATUSES,
  appointmentNote,
  bookingCrew,
  bookingWant,
  coveredLine,
  portalJobPath,
  workOrderFields,
  type AmcJobFacts,
  type AmcJobKind,
} from "@/lib/amc/fsm-work-order";
import { DEFAULT_ORG_TIMEZONE, zonedDateString, zonedTimeToUtc } from "@/lib/scheduling/org-time";
import { recordAmcAudit } from "@/lib/server/amc/audit";
import { quoteLinesFrom } from "@/lib/server/amc/quotations";
import { readCharge } from "@/lib/server/amc/visit-charges";
import { fsmClientWritesReady } from "@/lib/server/snagging/fsm-clients";
import { blueprintTransition } from "@/lib/server/snagging/fsm-job-sync";
import { convertEstimate, estimateAddress, quotationAddress, serviceLineItems, serviceTaxes } from "@/lib/server/snagging/fsm-quotation-sync";
import { createFsmAppointment, updateFsmAppointment } from "@/lib/server/zoho/appointments";
import { fsmFetch, fsmGetRecord, getFsmAccessToken, toFsmDateTime, type FsmResult } from "@/lib/server/zoho/fsm-client";
import { fsmMessage } from "@/lib/server/zoho/fsm-contacts";

/*
  Every AMC job in Zoho FSM (rules in lib/amc/fsm-work-order.ts).

  Booking (2 Dec 2026, the user: "create when scheduled"): when a PPM
  visit, call out or additional work has a date and a crew, its work order
  is made with an appointment for that crew, and a note on it links to the
  job in the portal. A move or a crew change reschedules the appointment;
  taken off the schedule, not done or cancelled, it is cancelled. Only a
  change is sent: the schedule last sent is kept on the job.

  Completion (1 Dec 2026): when the job is closed, the same work order is
  brought up to date (its PPM status, Chargeable, additional work found,
  the priced lines of a chargeable job) and completed through its
  appointment, as this FSM account completes work orders (Snagging found:
  dispatch, start, complete). A job never booked gets both then.

  - The client is the contract's FSM client (put there on signing).
  - Covered work: its services at no charge (AED 0, Chargeable unticked; FSM keeps Billing Status itself).
  - Chargeable work: the approved quotation's lines and prices, linked to
    its FSM estimate (marked converted), Chargeable ticked.

  Off unless AMC_FSM_JOBS=on, and never while FSM is read-only. Never
  throws: the job is saved in the portal either way; the outcome is kept on
  the record (fsm_sync_error) and in its audit trail, and it can be sent
  again from the job's page.
*/

type Admin = SupabaseClient;
type Row = Record<string, unknown>;
type Actor = { id: string | null; label: string | null };

export const TABLE: Record<AmcJobKind, string> = { ppm: "amc_visits", call_out: "amc_call_outs", additional_work: "amc_additional_works" };
const AUDIT_ENTITY: Record<AmcJobKind, string> = { ppm: "visit", call_out: "call_out", additional_work: "additional_work" };

export type AmcJobFsmResult =
  | { ok: true; state: "created" | "completed" | "already"; workOrderId: string; workOrderName: string | null; completed: boolean; note?: string }
  | { ok: false; state: "off" | "not_done" | "no_client" | "no_lines" | "not_migrated" | "failed"; message: string };

export type AmcBookingResult = (
  | { ok: true; state: "booked" | "rescheduled" | "cancelled" | "unchanged" | "skipped"; message?: string; workOrderName?: string | null; appointmentName?: string | null }
  | { ok: false; state: "off" | "no_client" | "no_lines" | "not_migrated" | "failed"; message: string }
) & { key?: string };

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.map(String).filter(Boolean) : []);
const CANCELLED = /cancel/i;
const COMPLETED = /completed|closed/i;

/* One FSM change at a time per job: a board move and a save of the same job never book it twice. */
const chains = new Map<string, Promise<unknown>>();
function oneAtATime<T>(key: string, run: () => Promise<T>): Promise<T> {
  const next = (chains.get(key) ?? Promise.resolve()).then(run, run);
  const settled = next.then(() => undefined, () => undefined);
  chains.set(key, settled);
  void settled.then(() => {
    if (chains.get(key) === settled) chains.delete(key);
  });
  return next;
}

/** A failed FsmResult from the scheduling helpers as one line. */
function resultMessage(r: FsmResult): string {
  const detail = r.json?.details ? fsmMessage(r.json.details, r.status) : null;
  return [str(r.json?.error), detail].filter(Boolean).join(": ") || `Zoho FSM answered ${r.status}.`;
}

function portalUrl(kind: AmcJobKind, id: string): string {
  const base = (process.env.NEXT_PUBLIC_APP_URL || process.env.APP_URL || "https://portal.yallafixit.ae").replace(/\/+$/, "");
  return `${base}${portalJobPath(kind, id)}`;
}

export function amcFsmJobsEnabled(): boolean {
  return (process.env.AMC_FSM_JOBS ?? "").trim().toLowerCase() === "on";
}

/* ------------------------------------------------------------------ */
/* The FSM services the lines go under                                 */
/* ------------------------------------------------------------------ */

let serviceList: { at: number; items: Array<{ id: string; name: string }> } | null = null;

async function fsmServices(token: string): Promise<Array<{ id: string; name: string }>> {
  if (serviceList && Date.now() - serviceList.at < 10 * 60_000) return serviceList.items;
  const items: Array<{ id: string; name: string }> = [];
  for (let page = 1; page <= 30; page += 1) {
    const res = await fsmFetch(token, `/Service_And_Parts?page=${page}&per_page=200`);
    if (res.status === 204 || !res.ok) break;
    for (const item of (res.json?.data ?? []) as Row[]) {
      if (item.$inactive || (item.Type && !/service/i.test(String(item.Type)))) continue;
      items.push({ id: String(item.id), name: String(item.Name ?? "").trim() });
    }
    if (!res.json?.info?.more_records) break;
  }
  serviceList = { at: Date.now(), items };
  return items;
}

/** The FSM service for an AMC service: its saved mapping, else one by name for the kind of job. */
export async function serviceFor(admin: Admin, token: string, amcServiceId: string | null, kind: AmcJobKind): Promise<string | null> {
  if (amcServiceId) {
    const { data } = await admin.from("amc_fsm_service_mappings").select("fsm_service_id").eq("amc_service_id", amcServiceId).eq("active", true).maybeSingle<Row>();
    if (str(data?.fsm_service_id)) return String(data!.fsm_service_id);
  }
  const fromEnv = (kind === "ppm" ? process.env.AMC_FSM_PPM_SERVICE_ID : process.env.AMC_FSM_CALL_OUT_SERVICE_ID)?.trim();
  if (fromEnv) return fromEnv;
  const items = await fsmServices(token);
  /*
    Only names that mean the kind of job. A bare /emergency/ took "Replacement
    of Emergency Light" for an AC call out (2 Dec 2026): FSM's catalogue is
    full of one-off services, so an unmapped call out goes under the general
    maintenance service until its AMC service is mapped.
  */
  const patterns = kind === "ppm" ? [/AMC.*PLANNED PREVENTIVE/i, /planned preventive/i, /\bPPM\b/i] : [/AMC.*CALL ?OUT/i, /\bcall ?outs?\b/i, /AMC.*emergency/i, /AMC Additional Work/i, /Various Maintenance Work/i];
  for (const p of patterns) {
    const hit = items.find((s) => p.test(s.name));
    if (hit) return hit.id;
  }
  return null;
}

/**
 * The priced lines of a chargeable job without an approved quotation (a
 * small call out confirmed on WhatsApp, DEV-407): its recorded charge, as a
 * quotation would carry it. Null when nothing is charged.
 */
async function chargeAsQuotation(admin: Admin, kind: "call_out" | "additional_work", id: string): Promise<Row | null> {
  const { charge } = await readCharge(admin, kind, id).catch(() => ({ charge: null }));
  if (!charge || !(Number(charge.total) > 0)) return null;
  return { lines: quoteLinesFrom(charge.lines), tax_rate: charge.vatAmount > 0 ? 5 : 0, total: charge.total, fsm_service_id: null, fsm_estimate_id: null };
}

/* ------------------------------------------------------------------ */
/* What the job is                                                     */
/* ------------------------------------------------------------------ */

interface Job {
  /** The job's own row. */
  rec: Row;
  facts: AmcJobFacts;
  contractId: string;
  propertyId: string | null;
  contactId: string | null;
  existing: { id: string; name: string | null } | null;
  migrated: boolean;
  covered: Array<{ amcServiceId: string | null; description: string; quantity: number }>;
  quotation: Row | null;
}

async function approvedQuotation(admin: Admin, kind: "call_out" | "additional_work", id: string): Promise<Row | null> {
  const { data } = await admin
    .from("amc_quotations")
    .select("id, quote_number, status, lines, tax_rate, total, fsm_service_id, fsm_estimate_id")
    .eq("entity_type", kind)
    .eq("entity_id", id)
    .eq("status", "approved")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle<Row>();
  return data ?? null;
}

/* "book": what is planned, for a job being scheduled; "complete": what was done, for a closed job. */
async function loadJob(admin: Admin, kind: AmcJobKind, id: string, stage: "book" | "complete" = "complete"): Promise<Job | { error: AmcJobFsmResult }> {
  const { data: rec, error } = await admin.from(TABLE[kind]).select("*").eq("id", id).maybeSingle<Row>();
  if (error) {
    if (/fsm_work_order_id/.test(error.message)) return { error: { ok: false, state: "not_migrated", message: "The FSM work order columns are not on this database yet (migration 20261201100000)." } };
    return { error: { ok: false, state: "failed", message: error.message } };
  }
  if (!rec) return { error: { ok: false, state: "failed", message: "Job not found." } };
  /* Without the columns a preview still builds; sending needs them (it records the work order made). */
  const migrated = "fsm_work_order_id" in rec;
  const contractId = String(rec.contract_id);
  const { data: c } = await admin.from("amc_contracts").select("contract_number, proposal_number, property_id, property_label, fsm_contact_id").eq("id", contractId).maybeSingle<Row>();
  const contractNumber = str(c?.contract_number) ?? str(c?.proposal_number) ?? "";
  const where = (str(c?.property_label) ?? "").split(",").slice(0, 2).join(",").trim();
  const existing = str(rec.fsm_work_order_id) ? { id: String(rec.fsm_work_order_id), name: str(rec.fsm_work_order_name) } : null;
  const base = { rec, contractId, propertyId: str(c?.property_id), contactId: str(c?.fsm_contact_id), existing, migrated };
  const completing = stage === "complete";

  if (kind === "ppm") {
    const status = String(rec.status ?? "");
    if (completing && !(DONE_VISIT_STATUSES as readonly string[]).includes(status)) return { error: { ok: false, state: "not_done", message: "Only a visit closed with work done goes to FSM." } };
    const [{ data: lines }, { data: sheet }] = await Promise.all([
      admin.from("amc_visit_lines").select("service_id, service_label, status").eq("visit_id", id),
      admin.from("amc_visit_job_sheets").select("additional_work").eq("visit_id", id).maybeSingle<Row>(),
    ]);
    /* Booking: every service planned on the visit; completion: the ones done. */
    const done = ((lines ?? []) as Row[]).filter((l) => (completing ? l.status === "completed" || l.status === "partially_completed" : l.status !== "cancelled"));
    return {
      ...base,
      quotation: null,
      covered: done.map((l) => ({ amcServiceId: str(l.service_id), description: `${String(l.service_label)} (visit ${String(rec.visit_no)})`, quantity: 1 })),
      facts: {
        kind,
        ref: `V${String(rec.visit_no)}`,
        contractNumber,
        where,
        visitStatus: completing ? status : null,
        chargeable: false,
        additionalWorkFound: completing && (status === "completed_with_additional_work" || (Array.isArray(sheet?.additional_work) && (sheet!.additional_work as unknown[]).length > 0)),
      },
    };
  }

  if (kind === "call_out") {
    if (completing && rec.status !== "closed") return { error: { ok: false, state: "not_done", message: "Only a closed call out goes to FSM." } };
    const chargeable = rec.coverage === "chargeable";
    /* Its approved quotation, else what was charged on the visit; chargeable either way (it is never Non Billable). */
    const quotation = chargeable ? ((await approvedQuotation(admin, "call_out", id)) ?? (await chargeAsQuotation(admin, "call_out", id))) : null;
    const { data: works } = await admin.from("amc_additional_works").select("id").eq("call_out_id", id).limit(1);
    return {
      ...base,
      quotation,
      covered: chargeable && quotation ? [] : [{ amcServiceId: rec.priority === "emergency" ? "emergency" : "non-emergency", description: `Call out ${String(rec.call_out_no)}: ${String(rec.issue ?? "").slice(0, 180)}`, quantity: 1 }],
      facts: { kind, ref: String(rec.call_out_no), contractNumber, where, priority: str(rec.priority), chargeable, additionalWorkFound: (works ?? []).length > 0 },
    };
  }

  if (completing && !["completed", "invoiced", "paid"].includes(String(rec.status))) return { error: { ok: false, state: "not_done", message: "Only completed additional work goes to FSM." } };
  const quotation = (await approvedQuotation(admin, "additional_work", id)) ?? (await chargeAsQuotation(admin, "additional_work", id));
  const total = Number(quotation?.total ?? 0);
  return {
    ...base,
    quotation: quotation && total > 0 ? quotation : null,
    covered: quotation && total > 0 ? [] : [{ amcServiceId: null, description: `Additional work ${String(rec.work_no)}: ${String(rec.finding ?? rec.description ?? "").slice(0, 180)}`, quantity: 1 }],
    facts: { kind, ref: String(rec.work_no), contractNumber, where, chargeable: total > 0 },
  };
}

/* ------------------------------------------------------------------ */
/* Sending                                                             */
/* ------------------------------------------------------------------ */

export async function syncAmcJobToFsm(admin: Admin, kind: AmcJobKind, id: string, actor: Actor): Promise<AmcJobFsmResult> {
  return oneAtATime(`${kind}:${id}`, () => completeJob(admin, kind, id, actor));
}

async function completeJob(admin: Admin, kind: AmcJobKind, id: string, actor: Actor): Promise<AmcJobFsmResult> {
  let result: AmcJobFsmResult;
  try {
    result = await send(admin, kind, id, actor);
  } catch (e) {
    result = { ok: false, state: "failed", message: e instanceof Error ? e.message : "Zoho FSM did not answer." };
  }
  if (result.state !== "off" && result.state !== "not_migrated" && result.state !== "not_done") {
    await admin
      .from(TABLE[kind])
      .update({ fsm_sync_error: result.ok ? null : result.message.slice(0, 500), fsm_synced_at: new Date().toISOString() })
      .eq("id", id)
      .then(() => undefined, () => undefined);
    await recordAmcAudit(admin, {
      entityType: AUDIT_ENTITY[kind],
      entityId: id,
      eventType: result.ok ? "fsm_work_order_sent" : "fsm_work_order_failed",
      actorId: actor.id,
      actorLabel: actor.label,
      payload: result.ok ? { workOrderId: result.workOrderId, workOrderName: result.workOrderName, completed: result.completed, note: result.note ?? null } : { state: result.state, message: result.message },
    }).catch(() => undefined);
  }
  return result;
}

/**
 * What would be sent, built with FSM reads only (1 Dec 2026): to check a
 * job's work order before sending, and to test where FSM is read-only. The
 * address is the contact's default (sending may add the property first).
 */
export async function previewAmcJobWorkOrder(admin: Admin, kind: AmcJobKind, id: string): Promise<{ ok: true; body: unknown } | { ok: false; message: string }> {
  /* A job not closed yet: the work order it is booked with. */
  let job = await loadJob(admin, kind, id);
  if ("error" in job && job.error.state === "not_done") job = await loadJob(admin, kind, id, "book");
  if ("error" in job) return { ok: false, message: job.error.ok ? "" : job.error.message };
  /* A client not yet in FSM still shows the lines; sending waits for the client. */
  const token = await getFsmAccessToken(admin);
  const built = await buildBody(admin, token, kind, job, null);
  return "error" in built ? { ok: false, message: built.error.ok ? "" : built.error.message } : { ok: true, body: built.body };
}

async function send(admin: Admin, kind: AmcJobKind, id: string, actor: Actor): Promise<AmcJobFsmResult> {
  if (!amcFsmJobsEnabled()) return { ok: false, state: "off", message: "Sending AMC jobs to Zoho FSM is switched off (AMC_FSM_JOBS)." };
  if (!(await fsmClientWritesReady(admin))) return { ok: false, state: "off", message: "Zoho FSM is not taking changes from the portal." };
  const job = await loadJob(admin, kind, id, "complete");
  if ("error" in job) return job.error;
  if (!job.migrated) return { ok: false, state: "not_migrated", message: "The FSM work order columns are not on this database yet (migration 20261201100000)." };
  if (job.existing && str(job.rec.fsm_completed_at)) return { ok: true, state: "already", workOrderId: job.existing.id, workOrderName: job.existing.name, completed: true };

  const token = await getFsmAccessToken(admin);
  const notes: string[] = [];
  /* The work order booked when the job was scheduled, brought up to date; else (never booked, or cancelled in FSM) a new one. */
  let wo = job.existing;
  let made = false;
  if (wo) {
    const current = await readWorkOrder(token, wo.id);
    if (!current || CANCELLED.test(String(current.Status ?? ""))) wo = null;
    else if (!COMPLETED.test(String(current.Status ?? ""))) {
      const updated = await updateForCompletion(admin, token, wo.id, job, current);
      if (updated) notes.push(updated);
    }
  }
  if (!wo) {
    const created = await makeWorkOrder(admin, token, kind, id, job, actor);
    if ("error" in created) return created.error;
    wo = created;
    made = true;
  }

  const done = await completeThroughAppointment(admin, token, kind, id, wo.id, job);
  if (done.done) await admin.from(TABLE[kind]).update({ fsm_completed_at: new Date().toISOString() }).eq("id", id);
  else notes.push(`Not completed in FSM: ${done.reason ?? "FSM did not complete it"}`);
  return { ok: true, state: made ? "created" : "completed", workOrderId: wo.id, workOrderName: wo.name, completed: done.done, ...(notes.length ? { note: notes.join(" ") } : {}) };
}

async function readWorkOrder(token: string, id: string): Promise<Row | null> {
  const res = await fsmGetRecord<Row>(token, "Work_Orders", id);
  return res.ok ? (res.record ?? null) : null;
}

/** The job's work order made in FSM, and kept on the job at once so it is never made twice. */
async function makeWorkOrder(admin: Admin, token: string, kind: AmcJobKind, id: string, job: Job, actor: Actor): Promise<{ id: string; name: string | null } | { error: AmcJobFsmResult }> {
  if (!job.contactId) return { error: { ok: false, state: "no_client", message: "The contract's client is not in Zoho FSM yet: create them in FSM from the contract, then send again." } };
  const built = await buildBody(admin, token, kind, job, actor);
  if ("error" in built) return built;
  const { body, estimateId } = built;
  if (estimateId) await convertEstimate(token, estimateId, `${job.facts.ref} in the portal.`).catch(() => undefined);
  let created = await fsmFetch(token, "/Work_Orders", { method: "POST", body: JSON.stringify(body) }, { retry: false });
  /* As Snagging found: FSM may refuse the estimate link ("waiting for approval"); the work order is made without it. */
  if (!created.ok && estimateId && /waiting for approval/i.test(fsmMessage(created.json, created.status))) {
    delete (body.data[0] as Row).Estimate;
    created = await fsmFetch(token, "/Work_Orders", { method: "POST", body: JSON.stringify(body) }, { retry: false });
  }
  if (!created.ok) return { error: { ok: false, state: "failed", message: fsmMessage(created.json, created.status) } };
  const workOrderId = String(created.json?.data?.Work_Orders?.[0]?.id ?? created.json?.data?.[0]?.details?.id ?? created.json?.data?.id ?? "");
  if (!workOrderId) return { error: { ok: false, state: "failed", message: "Zoho FSM made the work order but did not say which." } };
  const name = str((await readWorkOrder(token, workOrderId))?.Name);
  /* A new work order has no appointment yet. */
  await admin.from(TABLE[kind]).update({ fsm_work_order_id: workOrderId, fsm_work_order_name: name, fsm_appointment_id: null, fsm_appointment_name: null }).eq("id", id);
  job.existing = { id: workOrderId, name };
  return { id: workOrderId, name };
}

/** The approved quotation's lines, priced, under its FSM service. */
async function pricedLines(admin: Admin, token: string, quote: Row): Promise<unknown[] | { error: AmcJobFsmResult }> {
  const serviceId = str(quote.fsm_service_id) ?? (await serviceFor(admin, token, null, "additional_work"));
  if (!serviceId) return { error: { ok: false, state: "no_lines", message: "Zoho FSM has no service to put the lines under (\"AMC Additional Work\" or \"Various Maintenance Work\")." } };
  const taxes = await serviceTaxes(token, { inspection: serviceId });
  return serviceLineItems({ lines: quote.lines, tax_rate: quote.tax_rate }, { inspection: serviceId }, taxes);
}

/**
 * The booked work order told what was done: PPM status, Chargeable,
 * additional work found; a chargeable job loses Non Billable and gets its
 * priced lines beside the ones booked. Returns a note when FSM refused.
 */
async function updateForCompletion(admin: Admin, token: string, workOrderId: string, job: Job, current: Row): Promise<string | null> {
  const fields: Row = { ...workOrderFields(job.facts) };
  if (job.facts.chargeable && current.Billing_Status === "Non Billable") fields.Billing_Status = "Not yet Invoiced";
  const existingLines = ((current.Service_Line_Items ?? []) as Row[]).filter((l) => l?.id);
  if (job.quotation && !existingLines.some((l) => Number(l.List_Price ?? 0) > 0)) {
    const priced = await pricedLines(admin, token, job.quotation);
    if ("error" in priced) return priced.error.ok ? null : priced.error.message;
    /* The booked lines named by id, so they are kept, and the priced ones added. */
    fields.Service_Line_Items = [...existingLines.map((l) => ({ id: String(l.id) })), ...priced];
  }
  const res = await fsmFetch(token, `/Work_Orders/${encodeURIComponent(workOrderId)}`, { method: "PUT", body: JSON.stringify({ data: [fields] }) });
  return res.ok ? null : `The work order was not updated: ${fsmMessage(res.json, res.status)}.`;
}

/**
 * Completed as this FSM account completes a work order: through its
 * appointment, dispatched, started and completed with $complete_wo. The
 * booked appointment is used; one is made when there is none (a job never
 * booked), at the job's time for its crew. Then, if FSM still holds it
 * open, a forced completion of the work order.
 */
async function completeThroughAppointment(admin: Admin, token: string, kind: AmcJobKind, id: string, workOrderId: string, job: Job): Promise<{ done: boolean; reason?: string }> {
  const wo = await readWorkOrder(token, workOrderId);
  if (!wo) return { done: false, reason: "the work order could not be read from FSM" };
  if (COMPLETED.test(String(wo.Status ?? ""))) return { done: true };
  const live = ((wo.Appointments_X_Services ?? []) as Row[])
    .filter((axs) => (axs.Service_Appointment as Row | null)?.id && axs.is_line_item_active !== false && !CANCELLED.test(String(axs.SLI_Status ?? "")))
    .map((axs) => String((axs.Service_Appointment as Row).id));
  const booked = str(job.rec.fsm_appointment_id);
  let appointmentId = booked && live.includes(booked) ? booked : (live[0] ?? null);

  if (!appointmentId) {
    const crew = bookingCrew({ technicianIds: strings(job.rec.technician_ids), leadTechnicianId: str(job.rec.lead_technician_id) });
    const fallback = process.env.AMC_FSM_SERVICE_RESOURCE_ID?.trim();
    const resources = crew.length ? crew : fallback ? [fallback] : [];
    if (!resources.length) return { done: false, reason: "the job has no crew to book its FSM appointment to (set AMC_FSM_SERVICE_RESOURCE_ID for jobs closed without one)" };
    const start = str(job.rec.scheduled_start);
    const end = str(job.rec.scheduled_end);
    const timed = start && end && Date.parse(end) > Date.parse(start);
    const now = Date.now();
    const made = await createFsmAppointment({
      workOrderId,
      scheduledStart: timed ? start : new Date(now - 3600_000).toISOString(),
      scheduledEnd: timed ? end : new Date(now).toISOString(),
      serviceResourceIds: resources,
      summary: appointmentSummary(job),
      correlationId: id,
      scheduleType: "Time-bound",
    });
    if (!made.ok) return { done: false, reason: `its appointment could not be made: ${resultMessage(made)}` };
    const madeId = str(made.json?.appointmentId);
    if (!madeId) return { done: false, reason: "FSM made the appointment but sent no id back" };
    appointmentId = madeId;
    await admin.from(TABLE[kind]).update({ fsm_appointment_id: madeId, fsm_appointment_name: str(made.json?.appointmentName) }).eq("id", id);
  }

  /* Each step only when FSM offers it, so an appointment already dispatched or started carries on. */
  const steps: Array<[RegExp, string, Row | undefined]> = [
    [/^dispatch/i, "dispatch", undefined],
    [/^start/i, "start work", undefined],
    [/^complete/i, "complete work", { $complete_wo: true, $complete_pc_li: true }],
  ];
  let last: { done: boolean; reason?: string } = { done: false };
  for (const [pattern, label, data] of steps) {
    last = await blueprintTransition(token, "Service_Appointments", appointmentId, pattern, data, label);
    if (!last.done && !/offers no/i.test(String(last.reason ?? ""))) break;
  }
  await logCrewTimes(admin, token, kind, id, appointmentId);
  if (COMPLETED.test(String((await readWorkOrder(token, workOrderId))?.Status ?? ""))) return { done: true };
  /* Lines added at completion (a chargeable job's prices) are on no appointment: the work order is completed itself. */
  const forced = await blueprintTransition(token, "Work_Orders", workOrderId, /^complete/i, { $force_complete: true, Notes: `${job.facts.ref} completed in the portal (YFI app).` });
  if (COMPLETED.test(String((await readWorkOrder(token, workOrderId))?.Status ?? ""))) return { done: true };
  return { done: false, reason: forced.reason ?? last.reason ?? "FSM did not complete it" };
}

const SHEET_OWNER: Record<AmcJobKind, string> = { ppm: "visit_id", call_out: "call_out_id", additional_work: "additional_work_id" };

/**
 * The crew's real times on FSM. Starting and completing the appointment from
 * the portal makes FSM log a time sheet per technician that lasts a few
 * seconds (the moment the job is closed), and the appointment's actual times
 * follow it. Finance and Reports count technician hours from those, so a
 * job closed in the portal counted as nothing (WO4202, 3 Dec 2026). The time
 * sheets take the arrival and completion from the job sheet; FSM then moves
 * the appointment's actual times to match. A completed appointment's actual
 * times cannot be changed directly (FSM answers "record updated" and keeps
 * them).
 */
async function logCrewTimes(admin: Admin, token: string, kind: AmcJobKind, id: string, appointmentId: string): Promise<void> {
  try {
    const { data: sheet } = await admin.from("amc_visit_job_sheets").select("arrived_at, completed_at").eq(SHEET_OWNER[kind], id).maybeSingle<Row>();
    const start = str(sheet?.arrived_at);
    const end = str(sheet?.completed_at);
    if (!start || !end || !(Date.parse(end) > Date.parse(start))) return;
    const res = await fsmFetch(token, `/Service_Appointments/${encodeURIComponent(appointmentId)}/Time_Sheets`);
    const sheets = res.ok ? ((res.json?.data ?? []) as Row[]) : [];
    const want = { Start_Date_Time: toFsmDateTime(start), End_Date_Time: toFsmDateTime(end) };
    const stale = sheets.filter((t) => t.id && (Date.parse(String(t.Start_Date_Time)) !== Date.parse(want.Start_Date_Time) || Date.parse(String(t.End_Date_Time)) !== Date.parse(want.End_Date_Time)));
    if (!stale.length) return;
    /* By id in the body: FSM refuses a PUT to /Time_Sheets/{id} (INVALID_REQUEST_METHOD). */
    const put = await fsmFetch(token, "/Time_Sheets", { method: "PUT", body: JSON.stringify({ data: stale.map((t) => ({ id: String(t.id), ...want })) }) }, { retry: false });
    if (!put.ok) console.warn(`[amc:fsm] ${kind} ${id}: the crew's times were not put on FSM's time sheets: ${fsmMessage(put.json, put.status)}`);
  } catch (e) {
    console.warn(`[amc:fsm] ${kind} ${id}: the crew's times were not put on FSM's time sheets:`, e instanceof Error ? e.message : e);
  }
}

function appointmentSummary(job: Job): string {
  return [`AMC ${job.facts.ref}`, job.facts.contractNumber, job.facts.where].filter(Boolean).join(" · ").slice(0, 250);
}

/* ------------------------------------------------------------------ */
/* Booking: the scheduled job's appointment                            */
/* ------------------------------------------------------------------ */

/** The start of today in Dubai: a job ending before it is never booked now (an old day opened on the board). */
function startOfToday(): number {
  return zonedTimeToUtc(zonedDateString(new Date().toISOString(), DEFAULT_ORG_TIMEZONE), "00:00:00", DEFAULT_ORG_TIMEZONE).getTime();
}

/** A step of FSM's blueprint by name ("Cancel"); done when it is not offered because it already happened. */
/*
  FSM's Cancel step carries a Notes task: sent without a note it is refused
  ("Transition tasks data not found in custom data", 2 Dec 2026, a visit
  taken off the board). The reason goes in as that note.
*/
async function cancelInFsm(token: string, module: "Work_Orders" | "Service_Appointments", recordId: string, reason: string): Promise<{ done: boolean; reason?: string }> {
  const current = (await fsmGetRecord<Row>(token, module, recordId)).record;
  if (!current || CANCELLED.test(String(current.Status ?? ""))) return { done: true };
  if (COMPLETED.test(String(current.Status ?? ""))) return { done: false, reason: `it is already ${String(current.Status)} in FSM` };
  return blueprintTransition(token, module, recordId, /^cancel$/i, { Notes: `${reason} (YFI portal).` }, "cancel");
}

async function addAppointmentNote(token: string, appointmentId: string, workOrderId: string, kind: AmcJobKind, id: string, ref: string): Promise<void> {
  const note = appointmentNote(ref, portalUrl(kind, id));
  const body = JSON.stringify({ data: [{ Note_Title: note.title, Note_Content: note.content }] });
  const onAppointment = await fsmFetch(token, `/Service_Appointments/${encodeURIComponent(appointmentId)}/Notes`, { method: "POST", body }, { retry: false });
  /* Not on the appointment: on its work order, which the technician also sees. */
  if (!onAppointment.ok) await fsmFetch(token, `/Work_Orders/${encodeURIComponent(workOrderId)}/Notes`, { method: "POST", body }, { retry: false });
}

async function follow(admin: Admin, kind: AmcJobKind, id: string, actor: Actor, force: boolean): Promise<AmcBookingResult> {
  if (!amcFsmJobsEnabled()) return { ok: false, state: "off", message: "Sending AMC jobs to Zoho FSM is switched off (AMC_FSM_JOBS)." };
  if (!(await fsmClientWritesReady(admin))) return { ok: false, state: "off", message: "Zoho FSM is not taking changes from the portal." };
  const { data: rec, error } = await admin.from(TABLE[kind]).select("*").eq("id", id).maybeSingle<Row>();
  if (error) return { ok: false, state: "failed", message: error.message };
  if (!rec) return { ok: false, state: "failed", message: "Job not found." };
  if (!("fsm_schedule_key" in rec)) return { ok: false, state: "not_migrated", message: "The FSM columns are not on this database yet (migration 20261201100000)." };

  const want = bookingWant(kind, {
    status: String(rec.status ?? ""),
    start: str(rec.scheduled_start),
    end: str(rec.scheduled_end),
    technicianIds: strings(rec.technician_ids),
    leadTechnicianId: str(rec.lead_technician_id),
  });
  if (want.action === "leave") return { ok: true, state: "skipped", message: "The work has started: FSM is brought up to date when the job is closed." };
  if (!force && want.key === str(rec.fsm_schedule_key)) return { ok: true, state: "unchanged" };
  const key = want.key;
  let appointmentId = str(rec.fsm_appointment_id);
  const workOrderId = str(rec.fsm_work_order_id);

  if (want.action === "cancel") {
    if (!appointmentId && !(want.cancelWorkOrder && workOrderId)) return { ok: true, state: "skipped", message: "Nothing in FSM to cancel.", key };
    const token = await getFsmAccessToken(admin);
    if (appointmentId) {
      const r = await cancelInFsm(token, "Service_Appointments", appointmentId, want.reason);
      if (!r.done) return { ok: false, state: "failed", message: `Appointment ${str(rec.fsm_appointment_name) ?? appointmentId} not cancelled in FSM: ${r.reason ?? "FSM refused"}.`, key };
      await admin.from(TABLE[kind]).update({ fsm_appointment_id: null, fsm_appointment_name: null }).eq("id", id);
    }
    if (want.cancelWorkOrder && workOrderId) {
      const r = await cancelInFsm(token, "Work_Orders", workOrderId, want.reason);
      if (!r.done) return { ok: false, state: "failed", message: `Work order ${str(rec.fsm_work_order_name) ?? workOrderId} not cancelled in FSM: ${r.reason ?? "FSM refused"}.`, key };
    }
    return { ok: true, state: "cancelled", message: want.reason, key };
  }

  /* Not booked and already over: left alone (a later move to a coming day books it). */
  if (!appointmentId && Date.parse(want.end) < startOfToday()) return { ok: true, state: "skipped", message: "The job is in the past: it goes to FSM when it is closed." };

  const job = await loadJob(admin, kind, id, "book");
  if ("error" in job) return job.error.ok ? { ok: false, state: "failed", message: "" } : { ...job.error, state: job.error.state === "not_done" ? "failed" : job.error.state, key };
  const token = await getFsmAccessToken(admin);

  /* Its work order: the one made before, unless FSM cancelled it; else a new one. */
  let wo = job.existing;
  if (wo) {
    const current = await readWorkOrder(token, wo.id);
    if (!current || CANCELLED.test(String(current.Status ?? ""))) {
      wo = null;
      appointmentId = null;
    }
  }
  if (!wo) {
    const made = await makeWorkOrder(admin, token, kind, id, job, actor);
    if ("error" in made) return made.error.ok ? { ok: false, state: "failed", message: "" } : { ...made.error, state: made.error.state === "not_done" ? "failed" : made.error.state, key };
    wo = made;
    appointmentId = null;
  }

  if (appointmentId) {
    const moved = await updateFsmAppointment({ appointmentId, scheduledStart: want.start, scheduledEnd: want.end, serviceResourceIds: want.crew, correlationId: id });
    if (moved.ok) {
      /* A move renumbers the visits: the same work order and appointment take the new number. */
      await renameInFsm(token, job).catch(() => undefined);
      return { ok: true, state: "rescheduled", workOrderName: wo.name, appointmentName: str(rec.fsm_appointment_name), key };
    }
    /* Cancelled or gone in FSM: a new appointment is booked on the work order. */
    if (moved.status !== 409 && moved.status !== 404) return { ok: false, state: "failed", message: resultMessage(moved), key };
  }

  const booked = await createFsmAppointment({
    workOrderId: wo.id,
    scheduledStart: want.start,
    scheduledEnd: want.end,
    serviceResourceIds: want.crew,
    summary: appointmentSummary(job),
    correlationId: id,
    scheduleType: "Time-bound",
  });
  if (!booked.ok) return { ok: false, state: "failed", message: resultMessage(booked), key };
  const newId = str(booked.json?.appointmentId);
  const newName = str(booked.json?.appointmentName);
  if (!newId) return { ok: false, state: "failed", message: "Zoho FSM made the appointment but did not say which.", key };
  await admin.from(TABLE[kind]).update({ fsm_appointment_id: newId, fsm_appointment_name: newName }).eq("id", id);
  await addAppointmentNote(token, newId, wo.id, kind, id, job.facts.ref).catch(() => undefined);
  return { ok: true, state: "booked", workOrderName: wo.name, appointmentName: newName, key };
}

/**
 * Brings FSM in step with the job's schedule: booked, moved, re-crewed or
 * cancelled. `force` sends it even when nothing changed since the last send
 * (the job page's Send again). Never throws.
 */
export async function syncAmcJobBooking(admin: Admin, kind: AmcJobKind, id: string, actor: Actor, options: { force?: boolean } = {}): Promise<AmcBookingResult> {
  return oneAtATime(`${kind}:${id}`, async () => {
    let result: AmcBookingResult;
    try {
      result = await follow(admin, kind, id, actor, Boolean(options.force));
    } catch (e) {
      result = { ok: false, state: "failed", message: e instanceof Error ? e.message : "Zoho FSM did not answer." };
    }
    if (result.state === "off" || result.state === "not_migrated" || result.state === "unchanged") return result;
    /* The schedule tried is kept even when FSM refused: it is not sent again until it changes, or Send again. */
    const update: Row = { fsm_synced_at: new Date().toISOString(), fsm_sync_error: result.ok ? null : result.message.slice(0, 500) };
    if (result.key) update.fsm_schedule_key = result.key;
    if (result.state !== "skipped" || result.key) await admin.from(TABLE[kind]).update(update).eq("id", id).then(() => undefined, () => undefined);
    if (result.state !== "skipped") {
      await recordAmcAudit(admin, {
        entityType: AUDIT_ENTITY[kind],
        entityId: id,
        eventType: result.ok ? `fsm_appointment_${result.state}` : "fsm_appointment_failed",
        actorId: actor.id,
        actorLabel: actor.label,
        payload: result.ok ? { workOrderName: result.workOrderName ?? null, appointmentName: result.appointmentName ?? null, message: result.message ?? null } : { state: result.state, message: result.message },
      }).catch(() => undefined);
    }
    return result;
  });
}

/** After the caller has answered: each job's FSM appointment brought in step with its schedule. */
export function queueAmcJobBooking(admin: Admin, kind: AmcJobKind, ids: readonly string[], actor: Actor): void {
  if (!amcFsmJobsEnabled() || !ids.length) return;
  const run = async () => {
    for (const id of [...new Set(ids)]) {
      await syncAmcJobBooking(admin, kind, id, actor).catch((e) =>
        console.error(`[amc] FSM appointment for ${kind} ${id} failed:`, e instanceof Error ? e.message : e),
      );
    }
  };
  try {
    after(run);
  } catch {
    void run();
  }
}

/**
 * The job's work order and appointment named for it again: a visit's number
 * follows the dates, so a move or an added visit renumbers it (V1 became V2
 * while FSM still read "AMC PPM V1", 2 Dec 2026). Only through the FSM ids
 * kept on the job: nothing is ever made here, and a cancelled or finished
 * record is left as it is.
 */
async function renameInFsm(token: string, job: Job): Promise<string[]> {
  const renamed: string[] = [];
  const workOrderId = str(job.rec.fsm_work_order_id);
  if (workOrderId) {
    const summary = String(workOrderFields(job.facts).Summary);
    const wo = await readWorkOrder(token, workOrderId);
    const status = String(wo?.Status ?? "");
    if (wo && wo.Summary !== summary && !CANCELLED.test(status) && !COMPLETED.test(status)) {
      const res = await fsmFetch(token, `/Work_Orders/${encodeURIComponent(workOrderId)}`, { method: "PUT", body: JSON.stringify({ data: [{ Summary: summary }] }) });
      if (res.ok) renamed.push(str(wo.Name) ?? workOrderId);
    }
  }
  const appointmentId = str(job.rec.fsm_appointment_id);
  if (appointmentId) {
    const summary = appointmentSummary(job);
    const got = await fsmGetRecord<Row>(token, "Service_Appointments", appointmentId);
    const ap = got.ok ? (got.record ?? null) : null;
    const status = String(ap?.Status ?? "");
    if (ap && ap.Summary !== summary && !CANCELLED.test(status) && !COMPLETED.test(status)) {
      const res = await fsmFetch(token, `/Service_Appointments/${encodeURIComponent(appointmentId)}`, { method: "PUT", body: JSON.stringify({ data: [{ Summary: summary }] }) });
      if (res.ok) renamed.push(str(ap.Name) ?? appointmentId);
    }
  }
  return renamed;
}

/** After the caller has answered: renumbered jobs' FSM work orders and appointments take their new numbers. */
export function queueAmcJobRenames(admin: Admin, kind: AmcJobKind, ids: readonly string[]): void {
  if (!amcFsmJobsEnabled() || !ids.length) return;
  const run = async () => {
    for (const id of [...new Set(ids)]) {
      await oneAtATime(`${kind}:${id}`, async () => {
        const job = await loadJob(admin, kind, id, "book");
        if ("error" in job || (!str(job.rec.fsm_work_order_id) && !str(job.rec.fsm_appointment_id))) return;
        if (!(await fsmClientWritesReady(admin))) return;
        await renameInFsm(await getFsmAccessToken(admin), job);
      }).catch((e) => console.error(`[amc] FSM names for ${kind} ${id} not updated:`, e instanceof Error ? e.message : e));
    }
  };
  try {
    after(run);
  } catch {
    void run();
  }
}

/** The work order's body; `actor` null for a preview (no address is added to FSM then). */
async function buildBody(admin: Admin, token: string, kind: AmcJobKind, job: Job, actor: Actor | null): Promise<{ body: { data: Row[] }; estimateId: string | null } | { error: AmcJobFsmResult }> {
  const contactRes = job.contactId ? await fsmGetRecord<Row>(token, "Contacts", job.contactId) : null;
  const contact = contactRes?.ok ? (contactRes.record ?? null) : null;
  const address = actor ? await quotationAddress(admin, token, job.contactId!, job.propertyId, actor.id).catch(() => null) : null;

  /* The lines: the approved quotation's, priced; else the covered services at no charge. */
  let lines: unknown[] = [];
  const quote = job.quotation;
  if (quote) {
    const priced = await pricedLines(admin, token, quote);
    if ("error" in priced) return priced;
    lines = priced;
  } else {
    let sequence = 1;
    /*
      FSM (UAE VAT edition) refuses a work order whose lines carry no tax.
      A service with none set (the PPM service, 1 Dec 2026) borrows the VAT
      of the additional work service: at no charge it adds nothing.
    */
    const fallbackService = await serviceFor(admin, token, null, "additional_work");
    const fallbackTax = fallbackService ? ((await serviceTaxes(token, { inspection: fallbackService })).get(fallbackService) ?? null) : null;
    for (const c of job.covered) {
      const service = await serviceFor(admin, token, c.amcServiceId, kind);
      if (!service) continue;
      const tax = (await serviceTaxes(token, { inspection: service })).get(service) ?? fallbackTax;
      lines.push(
        coveredLine(
          service,
          c.description,
          c.quantity,
          sequence++,
          tax ? { Tax_Id: tax.Tax_Id, Tax_Name: tax.Tax_Name ?? null, Tax_Percentage: tax.Tax_Percentage ?? 5, Tax_Exemption_Id: null, Tax_Exemption_Code: null } : null,
        ),
      );
    }
  }
  if (!lines.length) {
    return { error: { ok: false, state: "no_lines", message: "No FSM service was found for this job's services. Map them in AMC → FSM services, then send again." } };
  }

  const estimateId = str(quote?.fsm_estimate_id);
  const body = {
    data: [
      {
        ...workOrderFields(job.facts),
        Contact: job.contactId ?? "(client not in Zoho FSM yet)",
        ...(contact?.Company && (contact.Company as Row).id ? { Company: String((contact.Company as Row).id) } : {}),
        ...(estimateId ? { Estimate: estimateId } : {}),
        ...(contact?.Email ? { Email: contact.Email } : {}),
        ...(contact?.Phone || contact?.Mobile ? { Phone: contact.Phone ?? contact.Mobile } : {}),
        Service_Address: estimateAddress((address ?? contact?.Service_Address) as Row | null, "Service"),
        Billing_Address: estimateAddress((contact?.Billing_Address ?? address ?? contact?.Service_Address) as Row | null, "Billing"),
        ...((address as Row | null)?.Territory && ((address as Row).Territory as Row).id ? { Territory: String(((address as Row).Territory as Row).id) } : {}),
        Service_Line_Items: lines,
      },
    ],
  };
  return { body, estimateId };
}

/**
 * After the caller has answered, so closing a job is never slowed or failed
 * by FSM. A job closed with work done is completed in FSM; one closed
 * without (a visit not completed) has its appointment cancelled instead.
 */
export function queueAmcJobToFsm(admin: Admin, kind: AmcJobKind, id: string, actor: Actor): void {
  if (!amcFsmJobsEnabled()) return;
  const run = () =>
    syncAmcJobToFsm(admin, kind, id, actor)
      .then((r): Promise<unknown> | AmcJobFsmResult => (r.state === "not_done" ? syncAmcJobBooking(admin, kind, id, actor) : r))
      .then(
        () => undefined,
        (e) => console.error(`[amc] FSM work order for ${kind} ${id} failed:`, e instanceof Error ? e.message : e),
      );
  try {
    after(run);
  } catch {
    void run();
  }
}
