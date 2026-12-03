/*
  Every AMC job in Zoho FSM (1 Dec 2026, the user: "all AMC jobs go to FSM,
  covered ones as Non-billable"; 2 Dec 2026: "create when scheduled").

  - When a job has a date and a crew, its FSM work order is made with an
    appointment for that crew, so it is in the technicians' FSM app with a
    note linking to the job in the portal (the checklist and photos are done
    in the YFI app).
  - A move or a crew change reschedules that appointment; a job taken off
    the schedule, not done or cancelled cancels it (and a cancelled job its
    work order).
  - When the job is closed, the same work order is completed through its
    appointment: Non Billable when the contract covers it, Chargeable when
    the client pays.

  The fields are the ones the FSM admins set up for AMC on work orders
  (read from FSM on 1 Dec 2026): Type, Work_Type__C (AMC PPM / Reactive /
  Additional Work), PPM_Status__C, Chargeable__C, Outside_AMC_Scope__C,
  Additional_Work_Identified__C and Billing_Status ("Non Billable").
  AMC_Contract_Ref__C is a fixed picklist in FSM (two old contract numbers),
  so the contract number goes in the summary until it is made a text field.

  Pure rules here; lib/server/amc/fsm-work-orders.ts reads and writes FSM.
*/

export type AmcJobKind = "ppm" | "call_out" | "additional_work";

/** A PPM visit's closing statuses that mean the work was done; a visit not completed sends nothing. */
export const DONE_VISIT_STATUSES = ["completed", "completed_with_additional_work", "partially_completed"] as const;

/** FSM's PPM_Status__C for the visit's status (its picklist mirrors the portal's). */
export const PPM_STATUS_LABEL: Record<string, string> = {
  completed: "Completed",
  completed_with_additional_work: "Completed with Additional Work",
  partially_completed: "Completed",
  not_completed: "Not Completed",
  pending_access: "Pending Access",
  rescheduled: "Rescheduled",
  cancelled: "Cancelled",
};

export interface AmcJobFacts {
  kind: AmcJobKind;
  /** V3 of AMC-C-2026-0009, CO-2026-0004, AW-2026-0006. */
  ref: string;
  contractNumber: string;
  where: string;
  /** Call outs: emergency or not. */
  priority?: string | null;
  /** PPM visits: the closing status. */
  visitStatus?: string | null;
  /** The client pays something for it (a chargeable call out, priced additional work). */
  chargeable: boolean;
  /** Additional work was found on the visit or call out. */
  additionalWorkFound?: boolean;
}

/** FSM's work order Type, as the office picks it. */
export function workOrderType(f: AmcJobFacts): string {
  if (f.kind === "ppm") return "Scheduled Maintenance";
  if (f.kind === "call_out") return f.priority === "emergency" ? "Emergency" : "Service";
  return "Maintenance";
}

/** FSM's Work_Type__C. */
export function workType(kind: AmcJobKind): "AMC PPM" | "Reactive" | "Additional Work" {
  return kind === "ppm" ? "AMC PPM" : kind === "call_out" ? "Reactive" : "Additional Work";
}

const KIND_WORDS: Record<AmcJobKind, string> = { ppm: "AMC PPM", call_out: "AMC call out", additional_work: "AMC additional work" };

/** The fields the portal sets on the work order besides the client, address and lines. */
export function workOrderFields(f: AmcJobFacts): Record<string, unknown> {
  return {
    Summary: [`${KIND_WORDS[f.kind]} ${f.ref}`, f.contractNumber, f.where].filter(Boolean).join(" · ").slice(0, 250),
    Type: workOrderType(f),
    Work_Type__C: workType(f.kind),
    Chargeable__C: f.chargeable,
    Outside_AMC_Scope__C: f.kind === "additional_work",
    Additional_Work_Identified__C: Boolean(f.additionalWorkFound),
    ...(f.kind === "ppm" && f.visitStatus && PPM_STATUS_LABEL[f.visitStatus] ? { PPM_Status__C: PPM_STATUS_LABEL[f.visitStatus] } : {}),
    /*
      Covered by the contract: done, never invoiced. FSM keeps Billing Status
      itself and ignores it from the API, on create and on update (WO4201,
      3 Dec 2026); what keeps covered work off Finance's invoice queue is a
      completed work order at AED 0 (isZeroValueCompleted). Sent in case FSM
      ever takes it.
    */
    ...(f.chargeable ? {} : { Billing_Status: "Non Billable" }),
  };
}

/** One line at no charge for a covered job: the FSM service, what was done, how many. */
export function coveredLine(service: string, description: string, quantity: number, sequence: number, tax: Record<string, unknown> | null) {
  return {
    Service: service,
    Description: description.slice(0, 250),
    Quantity: Math.max(1, Math.round(quantity) || 1),
    List_Price: 0,
    Sequence: sequence,
    ...(tax ? { Tax: tax } : {}),
  };
}

/* ------------------------------------------------------------------ */
/* Booking: what FSM should hold while the job is scheduled            */
/* ------------------------------------------------------------------ */

export interface BookingFacts {
  status: string;
  start: string | null;
  end: string | null;
  technicianIds: readonly string[];
  /** Booked first, so FSM makes them the lead. */
  leadTechnicianId?: string | null;
}

export type BookingWant =
  | { action: "book"; start: string; end: string; crew: string[]; key: string }
  | { action: "cancel"; reason: string; cancelWorkOrder: boolean; key: string }
  | { action: "leave" };

/* The work has started or is done: the appointment is left to completion. */
const WORK_STARTED: Record<AmcJobKind, readonly string[]> = {
  ppm: ["in_progress", "submitted", ...DONE_VISIT_STATUSES],
  call_out: ["attended", "resolved", "pending_works", "quoted", "closed"],
  additional_work: ["completed", "invoiced", "paid"],
};

/* Statuses in which a job with a date and a crew is booked in FSM. */
const BOOKABLE: Record<AmcJobKind, readonly string[]> = {
  ppm: ["scheduled", "rescheduled", "confirmed", "pending_access"],
  call_out: ["logged", "scheduled"],
  additional_work: ["scheduled"],
};

/** The crew in booking order: the lead first, the rest as given, no repeats. */
export function bookingCrew(f: Pick<BookingFacts, "technicianIds" | "leadTechnicianId">): string[] {
  const crew = [...new Set(f.technicianIds.map(String).filter(Boolean))];
  const lead = f.leadTechnicianId && crew.includes(f.leadTechnicianId) ? f.leadTechnicianId : null;
  return lead ? [lead, ...crew.filter((t) => t !== lead)] : crew;
}

/** What was sent, to send nothing when it has not changed (the board re-saves jobs it shows). */
export function scheduleKey(start: string, end: string, crew: readonly string[]): string {
  const at = (v: string) => {
    const ms = Date.parse(v);
    return Number.isNaN(ms) ? v : new Date(ms).toISOString();
  };
  return `${at(start)}|${at(end)}|${[...crew].sort().join(",")}`;
}

/** What FSM should hold for a job as it stands. */
export function bookingWant(kind: AmcJobKind, f: BookingFacts): BookingWant {
  const status = f.status;
  if (WORK_STARTED[kind].includes(status)) return { action: "leave" };
  if (status === "cancelled") return { action: "cancel", reason: "Cancelled in the portal", cancelWorkOrder: true, key: "cancelled" };
  if (kind === "ppm" && status === "not_completed") return { action: "cancel", reason: "Visit not completed; it is booked again when rescheduled", cancelWorkOrder: false, key: "not_completed" };
  const crew = bookingCrew(f);
  const placed = Boolean(f.start && f.end && crew.length && Date.parse(f.end) > Date.parse(f.start));
  if (placed && BOOKABLE[kind].includes(status)) return { action: "book", start: f.start!, end: f.end!, crew, key: scheduleKey(f.start!, f.end!, crew) };
  /* Taken off the schedule (no date or no crew, or back to not scheduled): its appointment goes; the work order stays for the next booking. */
  return { action: "cancel", reason: "Taken off the schedule in the portal", cancelWorkOrder: false, key: "unscheduled" };
}

/** Where the technician and the office open the job (the FSM note links here). */
export function portalJobPath(kind: AmcJobKind, id: string): string {
  return kind === "additional_work"
    ? `/extensions/amc-contracts/additional-works/${encodeURIComponent(id)}?tab=job_sheet`
    : `/extensions/amc-contracts/visits/${encodeURIComponent(id)}?tab=job_sheet`;
}

/** The note on the FSM appointment: what the job is and where its checklist and photos are done. */
export function appointmentNote(ref: string, portalUrl: string): { title: string; content: string } {
  return {
    title: `AMC job ${ref}`.slice(0, 120),
    content: [
      `Do this job in the YFI app: its checklist, photos and job sheet are filled in there, not in FSM.`,
      `The job in the portal: ${portalUrl}`,
      `Times and crew are set in the portal; a change made here in FSM is overwritten by the next change there.`,
    ].join("\n"),
  };
}
