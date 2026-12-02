import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

import { touchedIds } from "@/lib/server/amc/schedule-link";
import { AMC_ENTRY_READ_ONLY, AMC_KIND_LABELS, amcEntryHref } from "@/lib/scheduling/amc-entries";

/* DEV-489 (25 Nov 2026): AMC work on the Scheduling board. */

test("an AMC entry opens its record in AMC", () => {
  assert.equal(amcEntryHref("ppm", "v1"), "/extensions/amc-contracts/visits/v1");
  assert.equal(amcEntryHref("call_out", "c1"), "/extensions/amc-contracts/visits/c1");
  assert.equal(amcEntryHref("additional_work", "w1"), "/extensions/amc-contracts/additional-works/w1");
  assert.equal(amcEntryHref(null, "x"), null, "an ordinary entry has no AMC page");
  assert.match(AMC_ENTRY_READ_ONLY, /change or remove it in AMC/);
});

test("the AMC records a board request touches: one, or a bulk move", () => {
  assert.deepEqual(touchedIds({ action: "place", visitId: "v1", date: "2026-11-25" }), ["v1"]);
  assert.deepEqual(touchedIds({ action: "move", visitIds: ["v1", "v2"], date: "2026-11-26" }), ["v1", "v2"]);
  assert.deepEqual(touchedIds(null), []);
});

/* 2 Dec 2026 (the user): "yes add site visits to the board too". */
const read = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");

test("a site visit is on the board: on its inspector's row, opening the site visit, never sent to FSM", () => {
  assert.equal(amcEntryHref("site_visit", "a1"), "/extensions/amc-contracts/assessments/a1");
  assert.equal(AMC_KIND_LABELS.site_visit, "Site visit");

  const link = read("lib/server/amc/schedule-link.ts");
  assert.match(link, /export type AmcEntryKind = "ppm" \| "call_out" \| "additional_work" \| "site_visit"/);
  /* The inspector's technician row, for the hour the visit takes. */
  assert.match(link, /from\("technician_reference"\)\.select\("fsm_resource_id"\)\.eq\("user_profile_id", assessor\)/);
  assert.match(link, /SITE_VISIT_BOARD_MINUTES \* 60_000/);
  /* Booked or done stays; nothing is queued for FSM. */
  assert.match(link, /site_visit: \(s\) => s === "draft" \|\| s === "completed"/);
  assert.match(link, /if \(kind === "site_visit"\) \{\s*if \(siteVisitsRefused\) return;\s*\} else \{\s*queueAmcJobBooking/);
  /* Opening a day picks up site visits booked before this. */
  assert.match(link, /add\("site_visit", r\.id\)/);

  /* Booking, a new time or inspector, and deleting the draft each move it on the board. */
  assert.match(read("app/api/amc-contracts/assessments/book/route.ts"), /syncAmcScheduleEntry\(gate\.admin, "site_visit", booked\.assessmentId/);
  assert.match(read("app/api/amc-enquiries/[enquiryId]/site-visit/route.ts"), /syncAmcScheduleEntry\(gate\.admin, "site_visit", booked\.assessmentId/);
  const one = read("app/api/amc-contracts/assessments/[assessmentId]/route.ts");
  assert.equal(one.match(/syncAmcScheduleEntry\(gate\.admin, "site_visit", assessmentId/g)?.length, 2);

  /* Moved from its page, not from the board. */
  assert.match(read("lib/server/schedule-move.ts"), /if \(kind === "site_visit"\) throw new ContractError\("A site visit is moved from its page in AMC/);
});

test("a technician's site visit counts as booked in the crew pickers, once in the inspector search", () => {
  const visits = read("lib/server/amc/visits.ts");
  assert.match(visits, /siteVisit: true,/);
  assert.match(visits, /blocks\.push\(\.\.\.siteBlocks\)/);
  assert.match(visits, /if \(b\.siteVisit\) continue;/);
});

test("the migration lets the board hold a site visit, and only widens the check", () => {
  const sql = read("supabase/migrations/20261204100000_schedule_entries_amc_site_visits.sql");
  assert.match(sql, /amc_kind in \('ppm', 'call_out', 'additional_work', 'site_visit'\)/);
  const statements = sql.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
  assert.doesNotMatch(statements, /\b(delete|update|insert|drop table|drop column)\b/i);
});

test("an AMC job's own FSM appointment is not pulled onto the board beside its AMC entry (2 Dec 2026)", () => {
  const src = readFileSync(path.join(process.cwd(), "lib/server/zoho/import-appointments.ts"), "utf8");
  for (const table of ["amc_visits", "amc_call_outs", "amc_additional_works"]) assert.ok(src.includes(`"${table}"`), table);
  assert.match(src, /if \(amcOwned\.has\(appointment\.id\)\) \{\s*skips\.amcJob \+= 1;\s*continue;/);
  /* A copy pulled before, and not edited on the board, is taken off. */
  assert.match(src, /e\.needs_sync !== true &&\s*amcOwned\.has\(e\.fsm_appointment_id as string\)/);
  assert.match(src, /event_type: "fsm_amc_job_copies_removed"/);
});
