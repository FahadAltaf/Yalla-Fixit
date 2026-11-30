import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

import { amendmentActionSchema } from "@/lib/amc/amendments";

/* 30 Nov 2026 (the user): an applied early termination can be taken back before its day. */

const read = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");

test("undo says why", () => {
  assert.equal(amendmentActionSchema.safeParse({ action: "undo", comment: "The client decided to stay" }).success, true);
  assert.equal(amendmentActionSchema.safeParse({ action: "undo", comment: "" }).success, false);
});

test("undo: early termination only, applied, by an approver, before it takes effect; puts back what applying did", () => {
  const server = read("lib/server/amc/amendments.ts");
  assert.match(server, /case "undo"/);
  assert.match(server, /Only an early termination can be undone/);
  assert.match(server, /Only an AMC approver can undo an early termination/);
  assert.match(server, /has taken effect, so it can no longer be undone/);
  /* Restores exactly what applying wrote, found by the reasons it used. */
  assert.ok(server.includes("`Contract ends ${effectiveOn} (early termination)`"));
  assert.ok(server.includes("`Not owed: the contract ends ${effectiveOn} (early termination)`"));
  assert.match(server, /termination_effective_on: null/);
  assert.match(server, /fitAllowancesToEnd\(admin, contractId, contract\.startDate, contract\.endDate\)/);
  const panel = read("components/dashboard/extensions/amc-contracts/contract-amendments-panel.tsx");
  assert.match(panel, /Undo termination/);
  assert.match(panel, /title: "Undone"/);
});

test("change: notice, end date, refund and reason, with why it changed; ended again with the new values", () => {
  const ok = { action: "change_termination", noticeOn: "2026-11-30", effectiveOn: "2027-01-31", validReason: true, reason: "Client moving abroad", comment: "Client asked to stay until January" };
  assert.equal(amendmentActionSchema.safeParse(ok).success, true);
  assert.equal(amendmentActionSchema.safeParse({ ...ok, comment: "" }).success, false, "why it changed");
  assert.equal(amendmentActionSchema.safeParse({ ...ok, effectiveOn: null }).success, true, "the earliest the notice allows");
  const server = read("lib/server/amc/amendments.ts");
  assert.match(server, /case "change_termination"/);
  assert.match(server, /Only an AMC approver can change an early termination/);
  /* Put back, then applied again; restored as it was when the new values fail. */
  assert.match(server, /await undoTermination\(admin, contractId, row, config\);\s+const effectiveOn = terminationEffective\(action\.noticeOn/);
  assert.match(server, /await applyAmendment\(admin, contractId, row, actor, config\)\.catch/);
  assert.match(server, /eventType: "amendment_changed_early_termination"/);
  const panel = read("components/dashboard/extensions/amc-contracts/contract-amendments-panel.tsx");
  assert.match(panel, /Change the early termination/);
  assert.match(panel, /title: "Changed", what: describeChange\(c\)/);
});

test("the schedule impact: called off from the termination date, as applying does; a visit can be moved earlier", () => {
  const impact = read("components/dashboard/extensions/amc-contracts/termination-impact.tsx");
  assert.match(impact, /v\.windowStart >= effectiveOn/, "the rule cancelVisitsFrom uses (window_start >= the date)");
  assert.match(read("lib/server/amc/renewals.ts"), /\.gte\("window_start", from\)/);
  assert.match(impact, /isLeadTimeWarning/);
  /* Noted, not made: the moves run when the dialog is saved (30 Nov 2026, the user). */
  assert.match(impact, /export async function applyPendingMoves/);
  assert.doesNotMatch(impact, /visitsService|amendmentAction/, "the box itself moves nothing");
  const panel = read("components/dashboard/extensions/amc-contracts/contract-amendments-panel.tsx");
  assert.equal(panel.match(/<TerminationImpact\s/g)?.length, 2, "in the request and in Change");
});

test("in Change, a visit the termination called off can be moved before its end; refused moves leave it called off", () => {
  assert.equal(amendmentActionSchema.safeParse({ action: "move_visit", visitId: "7b1f3c2a-4d5e-4f60-8a71-92b3c4d5e6f7", date: "2026-12-20" }).success, true);
  assert.equal(amendmentActionSchema.safeParse({ action: "move_visit", visitId: "x", date: "2026-12-20" }).success, false);
  const server = read("lib/server/amc/amendments.ts");
  assert.match(server, /case "move_visit"/);
  assert.match(server, /was not called off by this termination/);
  assert.match(server, /Choose a day before/);
  /* The board's own move (crew, access notice), and put back on refusal. */
  assert.match(server, /performBoardAction\(\s*admin,\s*\{ action: "move"/);
  assert.match(server, /status: "cancelled", status_reason: reason/);
  assert.match(read("app/api/amc-contracts/[id]/amendments/[amendmentId]/route.ts"), /parsed\.data\.action === "move_visit"\) await syncAmcScheduleEntries/);
  assert.match(read("components/dashboard/extensions/amc-contracts/contract-amendments-panel.tsx"), /action: "move_visit"/);
});

test("moves are made only on save: request moves first with the board, Change moves after the new dates stand", () => {
  const panel = read("components/dashboard/extensions/amc-contracts/contract-amendments-panel.tsx");
  assert.match(panel, /applyPendingMoves\(\s*moves,\s*\(visitId, date, insideLeadTime\) => visitsService\.boardAction\(\{ action: "move"/);
  assert.match(panel, /applyPendingMoves\(\s*validMoves,\s*\(visitId, date, insideLeadTime\) => renewalsService\.amendmentAction\(contractId, amendment\.id, \{ action: "move_visit"/);
  assert.match(panel, /Moving visits alone needs no reason/);
  /* The server moves a still-planned visit too: the new date may keep it planned. */
  assert.match(read("lib/server/amc/amendments.ts"), /if \(PLANNABLE_STATUSES\.includes\(String\(v\.status\)/);
});

test("the refund breakdown: shown only once the reason is ticked, worked out with the function applying uses", () => {
  const box = read("components/dashboard/extensions/amc-contracts/refund-breakdown.tsx");
  assert.match(box, /if \(!basis \|\| !effectiveOn \|\| !accepted\) return null;/);
  assert.match(box, /proRataRefund\(/);
  assert.match(read("app/api/amc-contracts/[id]/amendments/route.ts"), /refundBasis: await refundBasis\(gate\.admin, id\)/);
  const panel = read("components/dashboard/extensions/amc-contracts/contract-amendments-panel.tsx");
  assert.equal(panel.match(/<RefundBreakdown /g)?.length, 3, "approve, change and the approver's request");
});
