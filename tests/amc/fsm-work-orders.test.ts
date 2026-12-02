import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  appointmentNote,
  bookingCrew,
  bookingWant,
  coveredLine,
  portalJobPath,
  scheduleKey,
  workOrderFields,
  workOrderType,
  workType,
} from "@/lib/amc/fsm-work-order";

/*
  1 Dec 2026 (the user): every AMC job in Zoho FSM, covered ones Non Billable.
  2 Dec 2026: made when scheduled, with an appointment for the crew; completed when closed.
*/

const read = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");

test("type and work type, as the FSM admins set them up", () => {
  assert.equal(workOrderType({ kind: "ppm", ref: "V1", contractNumber: "C", where: "", chargeable: false }), "Scheduled Maintenance");
  assert.equal(workOrderType({ kind: "call_out", ref: "CO", contractNumber: "C", where: "", priority: "emergency", chargeable: false }), "Emergency");
  assert.equal(workOrderType({ kind: "call_out", ref: "CO", contractNumber: "C", where: "", priority: "non_emergency", chargeable: true }), "Service");
  assert.equal(workOrderType({ kind: "additional_work", ref: "AW", contractNumber: "C", where: "", chargeable: true }), "Maintenance");
  assert.deepEqual([workType("ppm"), workType("call_out"), workType("additional_work")], ["AMC PPM", "Reactive", "Additional Work"]);
});

test("covered is Non Billable; chargeable is ticked and left to invoice; the PPM status and findings travel", () => {
  const ppm = workOrderFields({ kind: "ppm", ref: "V1", contractNumber: "AMC-C-2026-0009", where: "Unit 1", visitStatus: "completed_with_additional_work", chargeable: false, additionalWorkFound: true });
  assert.equal(ppm.Billing_Status, "Non Billable");
  assert.equal(ppm.Chargeable__C, false);
  assert.equal(ppm.PPM_Status__C, "Completed with Additional Work");
  assert.equal(ppm.Additional_Work_Identified__C, true);
  assert.equal(ppm.Summary, "AMC PPM V1 · AMC-C-2026-0009 · Unit 1");
  const aw = workOrderFields({ kind: "additional_work", ref: "AW-2026-0004", contractNumber: "C", where: "", chargeable: true });
  assert.equal("Billing_Status" in aw, false, "FSM's default: Not yet Invoiced");
  assert.equal(aw.Chargeable__C, true);
  assert.equal(aw.Outside_AMC_Scope__C, true);
  assert.deepEqual(coveredLine("svc", "AC Coil Cleaning", 0, 1, null), { Service: "svc", Description: "AC Coil Cleaning", Quantity: 1, List_Price: 0, Sequence: 1 });
});

test("completed on closing, once, never failing the job; off unless AMC_FSM_JOBS=on", () => {
  assert.match(read("lib/server/amc/job-sheets.ts"), /queueAmcJobToFsm\(admin, "ppm", visitId, actor\)/);
  assert.match(read("lib/server/amc/call-outs.ts"), /queueAmcJobToFsm\(admin, "call_out", id, actor\)/);
  assert.match(read("lib/server/amc/additional-works.ts"), /queueAmcJobToFsm\(admin, "additional_work", String\(row\.id\), actor\)/);
  const server = read("lib/server/amc/fsm-work-orders.ts");
  assert.match(server, /process\.env\.AMC_FSM_JOBS/);
  assert.match(server, /if \(job\.existing && str\(job\.rec\.fsm_completed_at\)\) return \{ ok: true, state: "already"/, "never completed twice");
  assert.match(server, /kept on the job at once so it is never made twice/);
  assert.match(server, /\$complete_wo: true/, "completed through its appointment, as this FSM account completes work orders");
  assert.match(server, /\$force_complete: true/);
  assert.match(server, /chargeAsQuotation\(admin, "call_out", id\)/, "a chargeable call out without a quotation uses its charge");
  assert.match(read("supabase/migrations/20261201100000_amc_jobs_fsm_work_orders.sql"), /ADD COLUMN IF NOT EXISTS fsm_work_order_id text/);
});

const at = (h: number) => `2026-12-10T${String(h).padStart(2, "0")}:00:00.000Z`;

test("a job with a date and a crew is booked; the lead goes first", () => {
  const want = bookingWant("ppm", { status: "scheduled", start: at(5), end: at(7), technicianIds: ["T2", "T1", "T2"], leadTechnicianId: "T1" });
  assert.equal(want.action, "book");
  if (want.action !== "book") return;
  assert.deepEqual(want.crew, ["T1", "T2"]);
  assert.equal(want.key, "2026-12-10T05:00:00.000Z|2026-12-10T07:00:00.000Z|T1,T2");
  assert.equal(bookingWant("call_out", { status: "logged", start: at(5), end: at(6), technicianIds: ["T1"] }).action, "book");
  assert.equal(bookingWant("additional_work", { status: "scheduled", start: at(5), end: at(6), technicianIds: ["T1"] }).action, "book");
  assert.deepEqual(bookingCrew({ technicianIds: ["A", "B"], leadTechnicianId: "Z" }), ["A", "B"], "a lead not on the crew is ignored");
});

test("the same schedule gives the same key, so the board re-saving a job sends nothing", () => {
  assert.equal(scheduleKey("2026-12-10T09:00:00+04:00", "2026-12-10T11:00:00+04:00", ["B", "A"]), scheduleKey(at(5), at(7), ["A", "B"]));
  assert.notEqual(scheduleKey(at(5), at(7), ["A"]), scheduleKey(at(6), at(7), ["A"]), "a move is a change");
  assert.notEqual(scheduleKey(at(5), at(7), ["A"]), scheduleKey(at(5), at(7), ["B"]), "a crew change is a change");
});

test("off the schedule cancels the appointment; cancelled cancels the work order too; started work is left to completion", () => {
  const unplaced = bookingWant("ppm", { status: "scheduled", start: at(5), end: at(7), technicianIds: [] });
  assert.deepEqual(unplaced.action === "cancel" && [unplaced.cancelWorkOrder, unplaced.key], [false, "unscheduled"]);
  const back = bookingWant("ppm", { status: "not_scheduled", start: null, end: null, technicianIds: ["T1"] });
  assert.equal(back.action, "cancel");
  const cancelled = bookingWant("call_out", { status: "cancelled", start: at(5), end: at(6), technicianIds: ["T1"] });
  assert.deepEqual(cancelled.action === "cancel" && cancelled.cancelWorkOrder, true);
  const notDone = bookingWant("ppm", { status: "not_completed", start: at(5), end: at(6), technicianIds: ["T1"] });
  assert.deepEqual(notDone.action === "cancel" && notDone.cancelWorkOrder, false, "rebooked on the same work order when rescheduled");
  for (const [kind, status] of [["ppm", "in_progress"], ["ppm", "completed"], ["call_out", "attended"], ["call_out", "closed"], ["additional_work", "completed"]] as const) {
    assert.equal(bookingWant(kind, { status, start: at(5), end: at(6), technicianIds: ["T1"] }).action, "leave", `${kind} ${status}`);
  }
  assert.equal(bookingWant("ppm", { status: "scheduled", start: at(7), end: at(5), technicianIds: ["T1"] }).action, "cancel", "an end before the start is not a slot");
});

test("the FSM note sends the technician to the YFI app and links the job in the portal", () => {
  assert.equal(portalJobPath("ppm", "v1"), "/extensions/amc-contracts/visits/v1?tab=job_sheet");
  assert.equal(portalJobPath("call_out", "c1"), "/extensions/amc-contracts/visits/c1?tab=job_sheet");
  assert.equal(portalJobPath("additional_work", "a1"), "/extensions/amc-contracts/additional-works/a1?tab=job_sheet");
  const note = appointmentNote("V3", "https://portal.example/x");
  assert.match(note.content, /YFI app/);
  assert.match(note.content, /https:\/\/portal\.example\/x/);
  assert.doesNotMatch(note.content, /Claude/);
});

test("booked when scheduled: every change of date, crew or status follows into FSM", () => {
  const server = read("lib/server/amc/fsm-work-orders.ts");
  assert.match(read("lib/server/amc/schedule-link.ts"), /queueAmcJobBooking\(admin, kind, \[id\]/, "after every AMC change and board move");
  assert.match(read("lib/server/amc/renewals.ts"), /queueAmcJobBooking\(admin, "ppm"/, "termination and cancellation");
  assert.match(read("lib/server/amc/amendments.ts"), /queueAmcJobBooking\(admin, "ppm"/, "undo termination and hold");
  assert.match(server, /if \(!force && want\.key === str\(rec\.fsm_schedule_key\)\) return \{ ok: true, state: "unchanged" \}/, "only a change is sent");
  assert.match(server, /updateFsmAppointment\(/, "a move reschedules the same appointment");
  assert.match(server, /oneAtATime\(/, "one FSM change at a time per job");
  assert.match(server, /Date\.parse\(want\.end\) < startOfToday\(\)/, "an old day opened on the board books nothing");
  assert.match(read("lib/server/amc/fsm-work-orders.ts"), /r\.state === "not_done" \? syncAmcJobBooking/, "a visit closed not completed cancels its appointment");
  assert.match(read("supabase/migrations/20261201100000_amc_jobs_fsm_work_orders.sql"), /ADD COLUMN IF NOT EXISTS fsm_appointment_id text/);
});
