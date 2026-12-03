import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

import { accessFromPasses, accessWindowProblem, confirmationAfterNewDay, defaultPassStatus, startProblems } from "@/lib/amc/visits";
import { refreshPropertyVisitsAccess } from "@/lib/server/amc/visits";
import { fakeSupabase } from "./fake-supabase";

const read = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");

/* 17 Nov 2026: a visit's access is worked out from its passes. */
const day = "2026-11-20";
const pass = (id: string, validUntil: string | null, uploadedAt = "2026-11-17T10:00:00Z") => ({ id, validUntil, uploadedAt });

test("a pass valid on the visit day approves it, until the latest such date", () => {
  assert.deepEqual(accessFromPasses([pass("a", "2026-11-25"), pass("b", "2026-11-30", "2026-11-17T11:00:00Z")], day, true), { status: "approved", validUntil: "2026-11-30", documentId: "b" });
});

test("a pass with no end date approves it with no end date", () => {
  assert.deepEqual(accessFromPasses([pass("a", null), pass("b", "2026-11-25")], day, true).validUntil, null);
});

test("passes that all run out before the visit leave it expired", () => {
  assert.equal(accessFromPasses([pass("a", "2026-11-18")], day, true).status, "expired");
});

test("no pass: pending when the property asks for one, else not required", () => {
  assert.equal(accessFromPasses([], day, true).status, "pending");
  assert.equal(accessFromPasses([], day, false).status, "not_required");
});

/* 17 Nov 2026: a visit starts only with its crew, time, client confirmation and access in place. */
test("start: every missing piece is named, with its tab", () => {
  const problems = startProblems({ status: "scheduled", contractActive: true, technicianIds: [], scheduledStart: null, scheduledEnd: null, clientConfirmation: "pending", accessStatus: "pending" });
  assert.deepEqual(problems.map((p) => p.tab), ["crew", "crew", "client", "access"]);
});

test("start: nothing missing, nothing to fix", () => {
  assert.deepEqual(startProblems({ status: "confirmed", contractActive: true, technicianIds: ["t1"], scheduledStart: "2026-11-20T05:00:00Z", scheduledEnd: "2026-11-20T11:00:00Z", clientConfirmation: "confirmed", accessStatus: "not_required" }), []);
});

test("start: a visit already under way cannot start again", () => {
  assert.equal(startProblems({ status: "in_progress", contractActive: true, technicianIds: ["t1"], scheduledStart: "x", scheduledEnd: "y", clientConfirmation: "confirmed", accessStatus: "approved" })[0].tab, null);
});

/* 3 Dec 2026: a visit started before the contract's coverage was closed without its usage being recorded. */
test("start: not before the contract's coverage starts", () => {
  const ready = { status: "confirmed", contractActive: true, technicianIds: ["t1"], scheduledStart: "2026-12-03T05:00:00Z", scheduledEnd: "2026-12-03T06:00:00Z", clientConfirmation: "confirmed", accessStatus: "not_required" };
  assert.deepEqual(startProblems({ ...ready, coverageStart: "2026-12-10", today: "2026-12-03" }), [{ tab: null, text: "Coverage starts on 10/12/2026: the visit can start from then." }]);
  assert.deepEqual(startProblems({ ...ready, coverageStart: "2026-12-10", today: "2026-12-10" }), []);
  assert.deepEqual(startProblems({ ...ready, coverageStart: null, today: "2026-12-03" }), []);
});

test("a property pass valid on the visit day approves the visits there", async () => {
  const w = fakeSupabase({
    amc_contracts: [{ id: "c1", property_id: "p1" }],
    amc_visits: [{ id: "v1", contract_id: "c1", status: "pending_access", target_date: "2026-11-20", scheduled_start: null, client_confirmation: "confirmed", access_status: "pending", access_valid_until: null, access_document_id: null }],
    amc_property_access_rules: [{ id: "r1", property_id: "p1", active: true }],
    amc_documents: [{ id: "d1", level: "property", entity_id: "p1", category: "Gate pass", expires_on: "2026-12-31", uploaded_at: "2026-11-17T10:00:00Z", superseded_by: null }],
  });
  assert.equal(await refreshPropertyVisitsAccess(w.client as never, "p1"), 1);
  const v = w.table("amc_visits")[0];
  assert.equal(v.access_status, "approved");
  assert.equal(v.status, "confirmed", "released from waiting for access");
});

/* 27 Nov 2026: approving a client's pass turned a planned visit of a confirmed schedule (no slot yet) into Not scheduled. */
test("released from waiting for access, a visit of a confirmed schedule is Scheduled again, slot or not", async () => {
  const visit = (id: string, contractId: string) => ({ id, contract_id: contractId, status: "pending_access", target_date: "2026-11-20", scheduled_start: null, client_confirmation: "pending", access_status: "pending", access_valid_until: null, access_document_id: null });
  const w = fakeSupabase({
    amc_contracts: [
      { id: "c1", property_id: "p1", ppm_confirmed_at: "2026-11-27T05:19:47Z" },
      { id: "c2", property_id: "p1", ppm_confirmed_at: null },
    ],
    amc_visits: [visit("v1", "c1"), visit("v2", "c2")],
    amc_property_access_rules: [{ id: "r1", property_id: "p1", active: true }],
    amc_documents: [{ id: "d1", level: "property", entity_id: "p1", category: "Gate pass", expires_on: "2026-12-31", uploaded_at: "2026-11-17T10:00:00Z", superseded_by: null }],
  });
  assert.equal(await refreshPropertyVisitsAccess(w.client as never, "p1"), 2);
  const status = (id: string) => w.table("amc_visits").find((v) => v.id === id)!.status;
  assert.equal(status("v1"), "scheduled", "part of a confirmed schedule");
  assert.equal(status("v2"), "not_scheduled", "a schedule not confirmed yet");
});

/* 17 Nov 2026: each pass has an access type and a status. */
const typed = (id: string, status: "approved" | "pending" | "rejected" | "expired" | "not_required", validUntil: string | null = null, uploadedAt = "2026-11-17T10:00:00Z") => ({ id, validUntil, uploadedAt, status });

test("a pass for an access rule starts approved; one for no rule starts pending", () => {
  assert.equal(defaultPassStatus("rule-1"), "approved");
  assert.equal(defaultPassStatus(null), "pending");
});

test("only an approved pass valid on the day approves the visit", () => {
  assert.equal(accessFromPasses([typed("a", "pending"), typed("b", "approved", "2026-11-25")], day, true).status, "approved");
  assert.deepEqual(accessFromPasses([typed("a", "pending", "2026-11-25")], day, true), { status: "pending", validUntil: "2026-11-25", documentId: "a" });
  assert.equal(accessFromPasses([typed("a", "rejected")], day, true).status, "rejected");
  assert.equal(accessFromPasses([typed("a", "not_required")], day, true).status, "not_required");
});

test("pending beats rejected; approved passes that ran out leave it expired", () => {
  assert.equal(accessFromPasses([typed("a", "rejected"), typed("b", "pending")], day, true).status, "pending");
  assert.equal(accessFromPasses([typed("a", "approved", "2026-11-10")], day, true).status, "expired");
  assert.equal(accessFromPasses([typed("a", "expired")], day, true).status, "expired");
});

test("a pass from before statuses counts as approved", () => {
  assert.equal(accessFromPasses([{ ...pass("a", null), status: null }], day, true).status, "approved");
});

test("a visit starts only with an approved pass valid on the day; the message says what is wrong", () => {
  const base = { status: "confirmed", contractActive: true, technicianIds: ["t1"], scheduledStart: "2026-11-20T05:00:00Z", scheduledEnd: "2026-11-20T07:00:00Z", clientConfirmation: "confirmed" };
  assert.deepEqual(startProblems({ ...base, accessStatus: "approved" }), []);
  assert.deepEqual(startProblems({ ...base, accessStatus: "not_required" }), []);
  for (const [status, word] of [["pending", "approved"], ["rejected", "rejected"], ["expired", "runs out"]] as const) {
    const problems = startProblems({ ...base, accessStatus: status });
    assert.equal(problems.length, 1);
    assert.equal(problems[0].tab, "access");
    assert.match(problems[0].text, new RegExp(word));
  }
});

/* 3 Dec 2026: an approved gate pass for Sun-Thu, 08:00-17:00 counted as access sorted for a Friday visit. */
test("access: the visit must fall on a day and at hours the property's rules allow", () => {
  const gate = { accessType: "community_gate_pass", permittedDays: ["0", "1", "2", "3", "4"], permittedFrom: "08:00:00", permittedTo: "17:00:00" };
  /* Fri 4 Dec 2026, 09:00-10:30 Dubai. */
  assert.equal(
    accessWindowProblem([gate], "2026-12-04T05:00:00Z", "2026-12-04T06:30:00Z"),
    "Community gate pass lets the crew in Sun, Mon, Tue, Wed, Thu, 08:00–17:00; the visit is Fri 04/12, 09:00–10:30. Move the visit to a time it allows.",
  );
  /* Thu 3 Dec, 09:00-10:30: allowed. */
  assert.equal(accessWindowProblem([gate], "2026-12-03T05:00:00Z", "2026-12-03T06:30:00Z"), null);
  /* Thu, 16:00-18:00 Dubai: runs past the gate's hours. */
  assert.match(accessWindowProblem([gate], "2026-12-03T12:00:00Z", "2026-12-03T14:00:00Z") ?? "", /Thu 03\/12, 16:00–18:00/);
  /* Thu, 07:00 Dubai: before it opens. */
  assert.ok(accessWindowProblem([gate], "2026-12-03T03:00:00Z", "2026-12-03T04:00:00Z"));
  /* Any day, no hours; no time set yet; no rules: nothing to say. */
  assert.equal(accessWindowProblem([{ accessType: "other", permittedDays: [], permittedFrom: null, permittedTo: null }], "2026-12-04T05:00:00Z", null), null);
  assert.equal(accessWindowProblem([gate], null, null), null);
  assert.equal(accessWindowProblem([], "2026-12-04T05:00:00Z", "2026-12-04T06:30:00Z"), null);

  const ready = { status: "confirmed", contractActive: true, technicianIds: ["t1"], scheduledStart: "2026-12-04T05:00:00Z", scheduledEnd: "2026-12-04T06:30:00Z", clientConfirmation: "confirmed", accessStatus: "approved" };
  const problems = startProblems({ ...ready, accessRules: [gate] });
  assert.deepEqual(problems.map((p) => p.tab), ["access"]);
});

/* 3 Dec 2026: a confirmed visit moved to another day still read "confirmed", and Ask to confirm still offered a request. */
test("confirmation: a new day asks the client again; a confirmed visit is not asked", () => {
  assert.deepEqual(confirmationAfterNewDay({ client_confirmation: "confirmed", status: "confirmed" }), {
    client_confirmation: "pending",
    confirmed_at: null,
    confirmed_by: null,
    confirmation_channel: null,
    status: "scheduled",
  });
  /* A reschedule sets its own status. */
  assert.equal("status" in confirmationAfterNewDay({ client_confirmation: "confirmed", status: "confirmed" }, "rescheduled"), false);
  assert.deepEqual(confirmationAfterNewDay({ client_confirmation: "pending", status: "scheduled" }), {});
  const server = read("lib/server/amc/visits.ts");
  assert.match(server, /if \(v\.client_confirmation === "confirmed"\) throw new ContractError\("The client already confirmed this visit\.", 409\)/);
  assert.match(server, /\.\.\.confirmationAfterNewDay\(v, reschedule \? "rescheduled" : null\)/);
  assert.match(read("lib/server/amc/ppm.ts"), /\.\.\.confirmationAfterNewDay\(v, reschedule \? "rescheduled" : null\)/);
  const ui = read("components/dashboard/extensions/amc-contracts/visit-sections.tsx");
  assert.doesNotMatch(ui, /Ask to confirm can go now/);
  assert.match(ui, /confirmed \? "None needed: the client confirmed"/);
});
