import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  contractLineDescription,
  estimateReached,
  estimateRef,
  estimateStep,
  estimateSummary,
  estimateTransitions,
  revisionFields,
} from "@/lib/amc/fsm-proposal-estimate";

/*
  2 Dec 2026 (the user): "FSM number when shared". A draft keeps its portal
  number; the first share makes the FSM estimate and the proposal takes its
  number; a later version shared is a revision, as Snagging does.
*/

const read = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");
const base = { fsmEstimateId: null, fsmEstimateNumber: null, fsmEstimateVersion: null, fsmRootRef: null, currentVersion: 1 };

test("the first share makes the estimate; the same version shared again makes nothing", () => {
  assert.deepEqual(estimateStep(base), { action: "create" });
  assert.deepEqual(estimateStep({ ...base, fsmEstimateId: "331", fsmEstimateNumber: "18271", fsmEstimateVersion: 1 }), { action: "keep" });
});

test("a later version shared is a revision of the first estimate", () => {
  const first = estimateStep({ ...base, fsmEstimateId: "331", fsmEstimateNumber: "18271", fsmEstimateVersion: 1, currentVersion: 2 });
  assert.deepEqual(first, { action: "revise", previous: { id: "331", ref: "331_18271" }, rootRef: "331_18271" });
  /* The third version points back to the first estimate as its root, and to the second as previous. */
  const third = estimateStep({ fsmEstimateId: "442", fsmEstimateNumber: "18290", fsmEstimateVersion: 2, fsmRootRef: "331_18271", currentVersion: 3 });
  assert.deepEqual(third, { action: "revise", previous: { id: "442", ref: "442_18290" }, rootRef: "331_18271" });
});

test("FSM's estimate refs are <id>_<number>, like Snagging's", () => {
  assert.equal(estimateRef("331", "18271"), "331_18271");
  assert.equal(estimateRef("331", null), "331");
});

test("standard and revision fields", () => {
  assert.deepEqual(revisionFields({ action: "create" }), { Quotation_Type__C: "Standard" });
  const fields = revisionFields({ action: "revise", previous: { id: "442", ref: "442_18290" }, rootRef: "331_18271" });
  assert.equal(fields.Quotation_Type__C, "Revision");
  assert.equal(fields.Revision_Type__C, "External");
  assert.equal(fields.Root_Quotation_Number__C, "331_18271");
  assert.equal(fields.Previous_Quotation_Number__C, "442_18290");
  assert.ok(fields.Reason__C.length > 0);
});

test("the estimate's status follows the proposal", () => {
  assert.deepEqual(estimateTransitions("draft"), []);
  assert.deepEqual(estimateTransitions("approved"), []);
  assert.deepEqual(estimateTransitions("proposal_sent"), ["mark_as_sent"]);
  for (const s of ["proposal_approved", "contract_sent", "signed", "active"]) assert.deepEqual(estimateTransitions(s), ["mark_as_sent", "approve"]);
  assert.deepEqual(estimateTransitions("proposal_rejected"), ["mark_as_sent", "reject"]);
});

test("a step FSM already has behind it is skipped", () => {
  assert.equal(estimateReached(null, "mark_as_sent"), false);
  assert.equal(estimateReached("New", "mark_as_sent"), false);
  assert.equal(estimateReached("Waiting For Approval", "mark_as_sent"), true);
  assert.equal(estimateReached("Waiting For Approval", "approve"), false);
  assert.equal(estimateReached("Approved", "approve"), true);
  assert.equal(estimateReached("Converted to Work Order", "approve"), true);
  assert.equal(estimateReached("Rejected", "reject"), true);
  assert.equal(estimateReached("Approved", "reject"), false);
});

test("the line and summary say what the estimate is for", () => {
  assert.equal(
    contractLineDescription({ services: ["HVAC", "Plumbing"], startDate: "2027-01-01", endDate: "2027-12-31", versionNo: 2 }),
    "Annual maintenance contract 2027-01-01 to 2027-12-31 (proposal V2): HVAC, Plumbing",
  );
  assert.equal(contractLineDescription({ services: [], versionNo: 1 }), "Annual maintenance contract (proposal V1)");
  assert.ok(contractLineDescription({ services: Array(100).fill("A long service name"), versionNo: 1 }).length <= 250);
  assert.equal(estimateSummary({ portalNumber: "AMC-2026-0012", versionNo: 1, where: "Tower A" }), "AMC proposal AMC-2026-0012 V1 · Tower A");
  assert.equal(estimateSummary({ portalNumber: "AMC-2026-0012", versionNo: 1, where: null }), "AMC proposal AMC-2026-0012 V1");
});

test("the migration is additive and nullable", () => {
  const sql = read("supabase/migrations/20261202100000_amc_proposal_fsm_estimates.sql");
  for (const col of ["portal_number", "fsm_estimate_id", "fsm_estimate_number", "fsm_estimate_version", "fsm_root_ref", "fsm_estimate_status", "fsm_estimate_error", "fsm_estimate_lock_until"]) {
    assert.match(sql, new RegExp(`ADD COLUMN IF NOT EXISTS ${col} `));
  }
  assert.doesNotMatch(sql, /(?<!IS )NOT NULL|DROP |UPDATE /);
});

test("the number is taken before anything is sent, and only when switched on", () => {
  const route = read("app/api/amc-submissions/send/route.ts");
  const ensure = route.indexOf("ensureProposalFsmNumber(admin, id");
  assert.ok(ensure > 0);
  assert.ok(ensure < route.indexOf("const token = mintLinkToken()"), "the number comes before the link is made");
  assert.match(route, /numbered\.state !== "off" && numbered\.state !== "not_migrated"/);
  assert.match(route, /if \(numberOnly\) return/);
  assert.match(route, /queueProposalEstimateStatus\(admin, id\)/);

  const server = read("lib/server/amc/fsm-proposal-estimate.ts");
  assert.match(server, /AMC_FSM_ESTIMATES/);
  assert.match(server, /fsm_estimate_lock_until\.is\.null/, "one estimate at a time");
  /* The number the documents print is kept in both places. */
  assert.match(server, /proposal_number: fsmNumber, customer/);
  assert.match(server, /proposalNumber: fsmNumber/);
  /* A proposal the client already holds keeps its number. */
  assert.match(server, /step\.action === "create" && row\.status === "proposal_sent"/);
});

test("the client's answer moves the estimate", () => {
  assert.match(read("app/api/amc/[token]/route.ts"), /syncProposalEstimateStatus\(admin, submissionId\)/);
  assert.match(read("lib/server/amc/client-decision.ts"), /queueProposalEstimateStatus\(admin, input\.id\)/);
});

test("the share dialog asks for the number first, so the PDF carries it", () => {
  const actions = read("components/dashboard/extensions/amc/use-amc-actions.tsx");
  assert.match(actions, /proposalNumber\(/);
  assert.match(read("modules/amc-submissions/services/amc-submissions-service.ts"), /number_only: true/);
});

test("the contract line takes FSM's Standard Rate by name: FSM's service record has no percentage (2 Dec 2026)", () => {
  const src = readFileSync(path.join(process.cwd(), "lib/server/amc/fsm-proposal-estimate.ts"), "utf8");
  assert.match(src, /tax\.Tax_Percentage != null \? Number\(tax\.Tax_Percentage\) === 5 : \/standard\/i\.test\(String\(tax\.Tax_Name \?\? ""\)\)/);
  assert.doesNotMatch(src, /tax && Number\(tax\.Tax_Percentage\) === 5 \? tax : null/);
});
