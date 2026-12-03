import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

import { siteVisitMissing } from "@/lib/amc/site-visit-address";
import { ALWAYS_COVERED_SERVICE_IDS, coveredFirst, withAlwaysCovered } from "@/lib/amc/covered-services";
import { SUSPENDED_SERVICE_IDS, getAmcSettingsDefaults, servicesForProperty } from "@/components/dashboard/extensions/amc/amc-settings";

/* 1 Dec 2026: the list before the team starts creating contracts. */

const read = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");

test("1. the Client ID is optional on the proposal", () => {
  assert.match(read("components/dashboard/extensions/amc/amc-types.ts"), /customerId: z\.string\(\)\.trim\(\)\.max\(60\)\.default\(""\)/);
});

test("2. no built-up or plot area on an AMC property, and a site visit never waits for one", () => {
  assert.deepEqual(siteVisitMissing({ unit_label: "Unit 1", building_name: "Tower", property_type: "apartment", bedrooms: 2, built_up_area_sqft: null }), []);
  assert.match(read("components/dashboard/extensions/amc-contracts/address-dialog.tsx"), /\n\s+hideAreas\n/);
});

test("3. any end date: only an end before the start is refused; activation keeps a period that is not whole months", () => {
  assert.match(read("app/api/amc-submissions/approval/route.ts"), /dates\.customer\.endDate <= dates\.customer\.startDate/);
  assert.doesNotMatch(read("components/dashboard/extensions/amc/index.tsx"), /The term is at least/);
  assert.match(read("lib/server/amc/contract-lifecycle.ts"), /any other\s+period keeps its length in days/);
});

test("5. proposals are priced as typed: no rate card, no reason", () => {
  const rc = read("lib/server/amc/rate-card.ts");
  assert.match(rc, /export const PROPOSAL_RATE_CARD_ON = false;/);
  for (const f of ["app/api/amc-submissions/route.ts", "lib/server/amc/business.ts", "lib/server/amc/enquiry-proposal.ts", "app/api/amc-proposal-rules/route.ts"]) assert.match(read(f), /proposalRateCard\(admin\)/, f);
  assert.match(read("app/api/amc-submissions/approval/route.ts"), /PROPOSAL_RATE_CARD_ON \? \(aboveCardProblem/);
});

test("6. no preferred months or days on the proposal", () => {
  assert.match(read("components/dashboard/extensions/amc/components/service-scope-button.tsx"), /\n\s+hidePlanning\n/);
});

test("7. hotline and call outs: always in, free, first on the contract", () => {
  assert.deepEqual([...ALWAYS_COVERED_SERVICE_IDS], ["helpdesk", "emergency", "non-emergency"]);
  const rows = withAlwaysCovered([{ serviceId: "ac-ppm", included: true, units: 2, frequency: 4, basePrice: 100 }, { serviceId: "emergency", included: false, units: 1, frequency: 1 }]);
  assert.deepEqual(rows.map((r) => [r.serviceId, r.included, (r as { free?: boolean }).free ?? false]), [["ac-ppm", true, false], ["emergency", true, true], ["helpdesk", true, true], ["non-emergency", true, true]]);
  assert.deepEqual(coveredFirst(rows).map((r) => r.serviceId), ["emergency", "helpdesk", "non-emergency", "ac-ppm"]);
  assert.match(read("components/dashboard/extensions/amc/amc-pricing.ts"), /isAlwaysCovered\(service\.id\) \? "Covered"/);
});

test("8. fire and life safety, gas detection, manpower and pool switched off; pest control kept; AC renamed", () => {
  const offered = servicesForProperty(getAmcSettingsDefaults(), "villa");
  const ids = offered.map((s) => s.id);
  for (const id of SUSPENDED_SERVICE_IDS) assert.ok(!ids.includes(id), id);
  assert.ok(ids.includes("pest-control"));
  assert.equal(offered.find((s) => s.id === "ac-ppm")?.label, "Air conditioning PPM and service");
  assert.equal(servicesForProperty({ services: [{ ...getAmcSettingsDefaults().services.find((s) => s.id === "ac-ppm")!, label: "AC Service (PPM)" }] }).at(0)?.label, "Air conditioning PPM and service", "a saved old name too");
});

test("10. the contract before approval, as a PDF marked Draft", () => {
  assert.match(read("components/dashboard/extensions/amc/amc-preview-dialog.tsx"), /Draft contract \(PDF\)/);
  assert.match(read("components/dashboard/extensions/amc/amc-pdf-utils.tsx"), /if \(watermark\) drawWatermark\(pdf, watermark, PAGE_W_MM, PAGE_H_MM\)/);
  assert.match(read("components/dashboard/extensions/amc/use-amc-actions.tsx"), /draft \? "DRAFT" : undefined/);
});

test("10. the draft follows the document that is open: the proposal's on the proposal, the contract's on the contract", () => {
  const dialog = read("components/dashboard/extensions/amc/amc-preview-dialog.tsx");
  assert.match(dialog, /!contractAvailable && shown === "proposal" \? \(\s*<DropdownMenuItem onClick=\{\(\) => onDownload\("proposal", "pdf", true\)\}>/);
  assert.match(dialog, /!contractAvailable && shown === "contract" \? \(\s*<DropdownMenuItem onClick=\{\(\) => onDownload\("contract", "pdf", true\)\}>/);
  /* No final contract file before approval, and the contract can be opened to read. */
  assert.match(dialog, /const finalFiles = shown === "proposal" \|\| contractAvailable;/);
  assert.doesNotMatch(dialog, /contractAvailable \? documentType : "proposal"/);
  assert.match(read("components/dashboard/extensions/amc/index.tsx"), /"Preview contract" : "Preview draft contract"/);
});

test("the wording list leaves out a call-out clause the contract prints as a scope section", () => {
  const wording = read("components/dashboard/extensions/amc/components/proposal-wording.tsx");
  assert.match(wording, /CALL_OUT_SCOPE\[clause\.role\] && scoped\.has\(CALL_OUT_SCOPE\[clause\.role\]\)\) continue;/);
});

test("a client answering on the link moves the enquiry with no portal id (the 2 Dec live build)", () => {
  assert.match(read("lib/server/amc/enquiries.ts"), /export async function followProposalStage\(admin: Admin, submissionId: string, actor: \{ id: string \| null; label: string \| null \} \| null = null\)/);
});

test("11. a crew change reaches the published day too, not only its open draft", () => {
  const link = read("lib/server/amc/schedule-link.ts");
  assert.match(link, /\.or\("is_current\.eq\.true,status\.eq\.published", \{ referencedTable: "schedule_versions" \}\)/);
  assert.match(link, /for \(const versionId of targets\)/);
});

test("12. a renumbered visit's FSM work order and appointment take the new number, by their stored ids", () => {
  const fsm = read("lib/server/amc/fsm-work-orders.ts");
  const rename = fsm.slice(fsm.indexOf("async function renameInFsm"), fsm.indexOf("export function queueAmcJobRenames"));
  /* Only the ids kept on the job: nothing is made here. */
  assert.match(rename, /str\(job\.rec\.fsm_work_order_id\)/);
  assert.match(rename, /str\(job\.rec\.fsm_appointment_id\)/);
  assert.doesNotMatch(rename, /method: "POST"/);
  assert.match(rename, /`\/Work_Orders\/\$\{encodeURIComponent\(workOrderId\)\}`, \{ method: "PUT"/);
  assert.match(rename, /`\/Service_Appointments\/\$\{encodeURIComponent\(appointmentId\)\}`, \{ method: "PUT"/);
  /* A move renames the moved visit; renumbering renames the others. */
  assert.match(fsm, /if \(moved\.ok\) \{\s*\/\*[^*]*\*\/\s*await renameInFsm\(token, job\)/);
  const ppm = read("lib/server/amc/ppm.ts");
  const renumber = ppm.slice(ppm.indexOf("export async function renumberVisits"), ppm.indexOf("async function runPpmAction"));
  assert.match(renumber, /queueAmcJobRenames\(admin, "ppm", moves\.map\(\(\[id\]\) => id\)\)/);
});

test("Find technicians never picks anyone; each crew editor opens on the booked crew", () => {
  /* 2 Dec 2026, the user: "everywhere we dont have to auto select technician when we search". */
  for (const file of ["visit-sections.tsx", "call-out-sections.tsx", "additional-work-sections.tsx", "raise-additional-work-dialog.tsx", "visit-board-dialogs.tsx"]) {
    const src = read(`components/dashboard/extensions/amc-contracts/${file}`);
    assert.doesNotMatch(src, /set(Picked|Crew|Selected)\([^)]*suggested\.technicianIds/, file);
    assert.doesNotMatch(src, /keepOrSuggest/, file);
  }
  assert.match(read("components/dashboard/extensions/amc-contracts/visit-board-dialogs.tsx"), /setSelected\(query\.keep\);/);
  /* "when we edit crew and technician already select so we have to show them" */
  assert.match(read("components/dashboard/extensions/amc-contracts/visit-sections.tsx"), /setOverride\(v\.assignmentNote \?\? ""\)/);
  assert.match(read("components/dashboard/extensions/amc-contracts/call-out-sections.tsx"), /if \(open\) setPicked\(c\.technicianIds\)/);
  assert.match(read("components/dashboard/extensions/amc-contracts/additional-work-sections.tsx"), /setOverride\(slot\.assignmentNote \?\? ""\)/);
  assert.match(read("components/dashboard/extensions/amc-contracts/visit-board-dialogs.tsx"), /setSelected\(visits\.length === 1 \? visits\[0\]\.technicianIds : \[\]\)/);
  /* Two action dialogs side by side no longer share key 0. */
  assert.match(read("components/dashboard/extensions/amc-contracts/call-out-shared.tsx"), /<ActionFormDialog key=\{`\$\{instance\}-\$\{state\.key\}`\}/);
  /* The FSM work order number beside the job's own in the header. */
  assert.match(read("components/dashboard/extensions/amc-contracts/visit-page.tsx"), /<FsmWorkOrderBadge kind=\{kind\} id=\{id\}/);
  assert.match(read("components/dashboard/extensions/amc-contracts/additional-work-page.tsx"), /<FsmWorkOrderBadge kind="additional_work"/);
});

test("FSM: a cancel carries its note; an unmapped call out is never put under an unrelated emergency service", () => {
  const fsm = read("lib/server/amc/fsm-work-orders.ts");
  assert.match(fsm, /blueprintTransition\(token, module, recordId, \/\^cancel\$\/i, \{ Notes: `\$\{reason\} \(YFI portal\)\.` \}, "cancel"\)/);
  assert.match(fsm, /cancelInFsm\(token, "Service_Appointments", appointmentId, want\.reason\)/);
  assert.doesNotMatch(fsm, /\/call \?out\/i, \/emergency\/i/);
  assert.match(fsm, /\/AMC\.\*emergency\/i, \/AMC Additional Work\/i, \/Various Maintenance Work\/i/);
  /* A call out booked as covered by decision says so first. */
  assert.match(read("lib/server/amc/call-outs.ts"), /\[`Covered by decision: \$\{overrideReason/);
});

test("FSM completion puts the crew's arrival and completion on its time sheets; the copy dialog never claims a copy that failed", () => {
  const fsm = read("lib/server/amc/fsm-work-orders.ts");
  const complete = fsm.slice(fsm.indexOf("async function completeThroughAppointment"), fsm.indexOf("function appointmentSummary"));
  assert.match(complete, /await logCrewTimes\(admin, token, kind, id, appointmentId\);\s*if \(COMPLETED\.test/);
  const log = fsm.slice(fsm.indexOf("async function logCrewTimes"), fsm.indexOf("function appointmentSummary"));
  assert.match(log, /\.select\("arrived_at, completed_at"\)\.eq\(SHEET_OWNER\[kind\], id\)/);
  assert.match(log, /`\/Service_Appointments\/\$\{encodeURIComponent\(appointmentId\)\}\/Time_Sheets`/);
  /* By id in the body: FSM refuses a PUT to /Time_Sheets/{id}. */
  assert.match(log, /fsmFetch\(token, "\/Time_Sheets", \{ method: "PUT"/);
  assert.doesNotMatch(read("components/dashboard/extensions/amc-contracts/send-options.tsx"), /Copied to your clipboard\. Paste it/);
});
