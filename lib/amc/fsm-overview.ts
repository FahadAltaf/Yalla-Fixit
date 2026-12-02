import { DONE_VISIT_STATUSES, bookingWant, type AmcJobKind } from "@/lib/amc/fsm-work-order";

/*
  AMC -> FSM mapping (2 Dec 2026, the user: "create new menu fsm mapping in
  amc that will show fsm related stuff, mean which data pushed to fsm, what
  are the errors, what are the sync options"). One page for everything the
  portal sends to Zoho FSM: jobs (work orders and appointments), estimates
  (proposals and quotations), clients and their contract slots, the service
  mapping, and the history of every send. Pure rules here; the reads are in
  lib/server/amc/fsm-overview.ts.
*/

/* ------------------------------------------------------------------ */
/* A job, as FSM should hold it                                        */
/* ------------------------------------------------------------------ */

export type JobFsmState = "completed" | "booked" | "in_progress" | "needs_send" | "error" | "not_sent" | "cancelled";

export const JOB_FSM_STATE_LABELS: Record<JobFsmState, string> = {
  completed: "Completed in FSM",
  booked: "Booked for the crew",
  in_progress: "Work started",
  needs_send: "Not in step",
  error: "FSM refused",
  not_sent: "Not sent",
  cancelled: "Cancelled",
};

export interface JobFsmFacts {
  kind: AmcJobKind;
  status: string;
  start: string | null;
  end: string | null;
  technicianIds: readonly string[];
  leadTechnicianId: string | null;
  workOrderId: string | null;
  appointmentId: string | null;
  scheduleKey: string | null;
  completedAt: string | null;
  error: string | null;
}

/** Closed in the portal with the work done: FSM completes its work order. */
export function jobIsDone(kind: AmcJobKind, status: string): boolean {
  if (kind === "ppm") return (DONE_VISIT_STATUSES as readonly string[]).includes(status);
  if (kind === "call_out") return status === "closed";
  return ["completed", "invoiced", "paid"].includes(status);
}

/**
 * Where a job stands against FSM, and why, from what the portal stored when
 * it last sent it. `now` is for "in the past" (never booked into a past day).
 */
export function jobFsmState(f: JobFsmFacts, now = Date.now()): { state: JobFsmState; reason: string } {
  if (f.error) return { state: "error", reason: f.error };
  if (jobIsDone(f.kind, f.status)) {
    return f.completedAt
      ? { state: "completed", reason: "Closed in the portal and completed in FSM." }
      : { state: "needs_send", reason: "Closed in the portal, not completed in FSM yet." };
  }
  const want = bookingWant(f.kind, { status: f.status, start: f.start, end: f.end, technicianIds: f.technicianIds, leadTechnicianId: f.leadTechnicianId });
  if (want.action === "leave") {
    return f.appointmentId
      ? { state: "in_progress", reason: "On site: FSM is brought up to date when the job is closed." }
      : { state: "not_sent", reason: "Started without an FSM booking: it goes to FSM when it is closed." };
  }
  if (want.action === "cancel") {
    if (f.appointmentId) return { state: "needs_send", reason: "Off the schedule in the portal, but its FSM appointment is still open." };
    if (f.status === "cancelled") return { state: "cancelled", reason: f.workOrderId ? "Cancelled; its work order was cancelled in FSM." : "Cancelled before it reached FSM." };
    return { state: "not_sent", reason: f.workOrderId ? "Not scheduled now; its work order is kept for the next booking." : "Not scheduled yet: it is booked once it has a date and a crew." };
  }
  if (f.appointmentId) {
    return f.scheduleKey === want.key
      ? { state: "booked", reason: "FSM has the same day, time and crew as the portal." }
      : { state: "needs_send", reason: "Moved or crew changed since FSM was last told." };
  }
  if (Date.parse(want.end) < now) return { state: "not_sent", reason: "In the past and never booked: it goes to FSM when it is closed." };
  return { state: "needs_send", reason: "Scheduled with a crew, not booked in FSM yet." };
}

/* ------------------------------------------------------------------ */
/* The history of sends                                                */
/* ------------------------------------------------------------------ */

export type FsmEventOutcome = "done" | "failed" | "skipped";

const EVENT_LABELS: Record<string, string> = {
  fsm_client_on_signing: "Client put into FSM",
  fsm_contract_slot: "Contract written to the FSM client",
  fsm_customer_linked: "FSM client linked",
  fsm_service_mapping_saved: "Service mapping saved",
  fsm_service_mapping_removed: "Service mapping removed",
  fsm_work_linked: "FSM work order linked",
  fsm_appointment_linked: "FSM appointment linked",
  fsm_work_unlinked: "FSM work unlinked",
  fsm_usage_recorded: "Usage recorded from FSM",
  fsm_usage_reversed: "Usage from FSM reversed",
  fsm_usage_skipped: "Usage from FSM skipped",
  fsm_mapping_failed: "FSM service not matched",
  fsm_quotation_recorded: "FSM quotation number recorded",
  fsm_quotation_not_chargeable: "No FSM quotation (not chargeable)",
  fsm_quotation_to_follow: "FSM quotation to follow",
  fsm_work_order_sent: "Work order sent to FSM",
  fsm_work_order_failed: "Work order not sent",
  fsm_appointment_booked: "Appointment booked in FSM",
  fsm_appointment_rescheduled: "Appointment moved in FSM",
  fsm_appointment_cancelled: "Appointment cancelled in FSM",
  fsm_appointment_failed: "Appointment not changed in FSM",
  proposal_fsm_estimate_created: "FSM estimate created",
  proposal_fsm_estimate_revised: "FSM estimate revised",
  proposal_fsm_estimate_failed: "FSM estimate not created",
  proposal_fsm_estimate_not_cancelled: "Old FSM estimate not cancelled",
};

/** The event types this page lists: everything sent to, or read from, FSM. */
export const FSM_EVENT_PREFIXES = ["fsm_", "proposal_fsm_"] as const;

export function fsmEventLabel(eventType: string): string {
  return EVENT_LABELS[eventType] ?? eventType.replace(/^proposal_/, "").replace(/_/g, " ").replace(/^fsm /, "FSM ").replace(/^./, (c) => c.toUpperCase());
}

const SKIPPED_STATES = new Set(["off", "no_client", "not_migrated", "not_done", "missing_details"]);

/** Whether the send worked, failed, or was not attempted (FSM switched off, no client yet). */
export function fsmEventOutcome(eventType: string, payload: Record<string, unknown> | null): FsmEventOutcome {
  if (/_(failed|not_cancelled)$/.test(eventType) || eventType === "fsm_mapping_failed") return "failed";
  if (eventType === "fsm_usage_skipped") return "skipped";
  const state = typeof payload?.state === "string" ? payload.state : null;
  if (state && SKIPPED_STATES.has(state)) return "skipped";
  if (state && ["failed", "full", "no_number", "taken", "not_found"].includes(state)) return "failed";
  return "done";
}

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/** One line on what FSM now holds, or why it was refused. */
export function fsmEventDetail(eventType: string, payload: Record<string, unknown> | null): string | null {
  const p = payload ?? {};
  const message = text(p.message) ?? text(p.reason);
  if (fsmEventOutcome(eventType, p) !== "done") return message;
  switch (eventType) {
    case "fsm_contract_slot":
      return p.slot ? `Contract ${p.slot} on the FSM ${p.record === "Companies" ? "company" : "contact"}` : message;
    case "fsm_client_on_signing":
      return p.state === "created" ? "Created in FSM" : p.state === "linked" ? "Matched to an existing FSM client" : p.state === "already" ? "Already in FSM" : message;
    case "fsm_work_order_sent":
      return [text(p.workOrderName) ?? text(p.workOrderId), p.completed ? "completed" : null, text(p.note)].filter(Boolean).join(" · ") || null;
    case "proposal_fsm_estimate_created":
    case "proposal_fsm_estimate_revised":
      return [text(p.number) ? `Estimate ${p.number}` : null, text(p.previousNumber) ? `was ${p.previousNumber}` : null].filter(Boolean).join(" · ") || null;
    default: {
      const names = [text(p.workOrderName), text(p.appointmentName), text(p.fsmQuotationNo) ?? text(p.number)].filter(Boolean);
      return names.length ? [...names, message].filter(Boolean).join(" · ") : message;
    }
  }
}

/* ------------------------------------------------------------------ */
/* Estimates                                                           */
/* ------------------------------------------------------------------ */

export type EstimateFsmState = "in_fsm" | "error" | "not_sent";

export function estimateFsmState(e: { estimateId: string | null; error: string | null }): EstimateFsmState {
  if (e.error) return "error";
  return e.estimateId ? "in_fsm" : "not_sent";
}
