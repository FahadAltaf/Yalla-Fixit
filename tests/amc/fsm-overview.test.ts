import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

import { estimateFsmState, fsmEventDetail, fsmEventLabel, fsmEventOutcome, jobFsmState, type JobFsmFacts } from "@/lib/amc/fsm-overview";
import { scheduleKey } from "@/lib/amc/fsm-work-order";
import { canSeeFsmMapping } from "@/lib/amc/fsm-mapping-access";

/*
  2 Dec 2026 (the user): "create new menu fsm mapping in amc that will show
  fsm related stuff, mean which data pushed to fsm, what are the errors,
  what are the sync options".
*/

const read = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");
const NOW = Date.parse("2026-12-02T08:00:00Z");
const START = "2026-12-04T05:00:00.000Z";
const END = "2026-12-04T07:00:00.000Z";
const job = (extra: Partial<JobFsmFacts> = {}): JobFsmFacts => ({
  kind: "ppm",
  status: "scheduled",
  start: START,
  end: END,
  technicianIds: ["t1"],
  leadTechnicianId: "t1",
  workOrderId: null,
  appointmentId: null,
  scheduleKey: null,
  completedAt: null,
  error: null,
  ...extra,
});

test("a refusal is shown before anything else", () => {
  assert.deepEqual(jobFsmState(job({ error: "Zoho said no", appointmentId: "a1" }), NOW), { state: "error", reason: "Zoho said no" });
});

test("a scheduled job: not in step until booked, booked when FSM has the same schedule", () => {
  assert.equal(jobFsmState(job(), NOW).state, "needs_send");
  const key = scheduleKey(START, END, ["t1"]);
  assert.equal(jobFsmState(job({ workOrderId: "w", appointmentId: "a", scheduleKey: key }), NOW).state, "booked");
  /* Moved or re-crewed since the last send. */
  assert.equal(jobFsmState(job({ workOrderId: "w", appointmentId: "a", scheduleKey: scheduleKey(START, END, ["t2"]) }), NOW).state, "needs_send");
});

test("a past job never booked waits for closing; a closed one waits for completion", () => {
  assert.equal(jobFsmState(job({ start: "2026-11-01T05:00:00Z", end: "2026-11-01T07:00:00Z" }), NOW).state, "not_sent");
  assert.equal(jobFsmState(job({ status: "completed" }), NOW).state, "needs_send");
  assert.equal(jobFsmState(job({ status: "completed", completedAt: "2026-12-04T08:00:00Z" }), NOW).state, "completed");
  assert.equal(jobFsmState(job({ kind: "call_out", status: "closed", completedAt: "x" }), NOW).state, "completed");
});

test("off the schedule: its open appointment is out of step; nothing in FSM is fine", () => {
  assert.equal(jobFsmState(job({ technicianIds: [], leadTechnicianId: null, appointmentId: "a" }), NOW).state, "needs_send");
  assert.equal(jobFsmState(job({ technicianIds: [], leadTechnicianId: null }), NOW).state, "not_sent");
  assert.equal(jobFsmState(job({ status: "cancelled", workOrderId: "w" }), NOW).state, "cancelled");
  assert.equal(jobFsmState(job({ status: "in_progress", appointmentId: "a" }), NOW).state, "in_progress");
});

test("each send in the history: its label, whether it worked, and FSM's answer", () => {
  assert.equal(fsmEventLabel("fsm_appointment_booked"), "Appointment booked in FSM");
  assert.equal(fsmEventLabel("fsm_something_new"), "FSM something new");
  assert.equal(fsmEventOutcome("fsm_work_order_failed", { message: "x" }), "failed");
  assert.equal(fsmEventOutcome("fsm_client_on_signing", { state: "off" }), "skipped");
  assert.equal(fsmEventOutcome("fsm_client_on_signing", { state: "failed", message: "Maher ID" }), "failed");
  assert.equal(fsmEventOutcome("fsm_contract_slot", { state: "full", message: "All slots" }), "failed");
  assert.equal(fsmEventOutcome("fsm_contract_slot", { record: "Contacts", slot: 2 }), "done");
  assert.equal(fsmEventDetail("fsm_contract_slot", { record: "Companies", slot: 2 }), "Contract 2 on the FSM company");
  assert.equal(fsmEventDetail("fsm_client_on_signing", { state: "failed", message: "Maher ID needed" }), "Maher ID needed");
  assert.equal(fsmEventDetail("proposal_fsm_estimate_created", { number: "18300", previousNumber: "AMC-2026-0012" }), "Estimate 18300 · was AMC-2026-0012");
  assert.equal(fsmEventDetail("fsm_appointment_booked", { workOrderName: "WO4200", appointmentName: "AP-5000" }), "WO4200 · AP-5000");
});

test("an estimate: refused, in FSM, or not there", () => {
  assert.equal(estimateFsmState({ estimateId: "1", error: "x" }), "error");
  assert.equal(estimateFsmState({ estimateId: "1", error: null }), "in_fsm");
  assert.equal(estimateFsmState({ estimateId: null, error: null }), "not_sent");
});

test("the page: on the AMC menu for the named accounts only, and the old address lands on its Services tab", () => {
  const menu = read("components/dashboard-layout/menu-items.tsx");
  assert.match(menu, /title: "FSM mapping",\s*url: "\/extensions\/amc-contracts\/fsm",[\s\S]{0,120}canSee: \(user: User\) => canSeeFsmMapping\(user\.email\)/);
  assert.match(read("app/(dashboard)/extensions/amc-contracts/fsm/page.tsx"), /canSeeFsmMappingPage\(\)/);
  assert.match(read("app/(dashboard)/extensions/amc-contracts/fsm-services/page.tsx"), /redirect\("\/extensions\/amc-contracts\/fsm\?tab=services"\)/);
  /* The contract's "Mapping" link only for those who can open it. */
  assert.match(read("components/dashboard/extensions/amc-contracts/contract-fsm.tsx"), /showMappingLink \?/);

  const route = read("app/api/amc-fsm/route.ts");
  assert.equal(route.match(/if \(!canSeeFsmMapping\(gate\.email\)\)/g)?.length, 2);
  assert.equal(read("app/api/amc-contracts/fsm/services/route.ts").match(/if \(!canSeeFsmMapping\(gate\.email\)\)/g)?.length, 2);
  /* Writing a contract again needs the rights on that contract; sending every job again, an approver. */
  assert.match(route, /requireManagedContract\(gate, action\.contractId, "write"\)/);
  assert.match(route, /if \(!gate\.canApprove\) return forbidden\("Only AMC approvers can send every job again\."\)/);

  /* Opening the page reads the portal only; the token never leaves the server. */
  const server = read("lib/server/amc/fsm-overview.ts");
  const overview = server.slice(server.indexOf("export async function fsmOverview"), server.indexOf("export async function testFsmConnection"));
  assert.doesNotMatch(overview, /fsmFetch|getFsmAccessToken/);
  assert.doesNotMatch(server, /select\("oauth_access_token/);
});

test("FSM mapping: the named account only, whatever the case or spacing of the email", () => {
  assert.equal(canSeeFsmMapping("balochdanish2020@gmail.com"), true);
  assert.equal(canSeeFsmMapping("  BalochDanish2020@Gmail.com "), true);
  assert.equal(canSeeFsmMapping("balochdanish2020+2@gmail.com"), false);
  assert.equal(canSeeFsmMapping("sami.f@tphgroup.me"), false);
  assert.equal(canSeeFsmMapping(""), false);
  assert.equal(canSeeFsmMapping(null), false);
  assert.equal(canSeeFsmMapping(undefined), false);
});
