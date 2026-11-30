import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

import { callOutActionSchema } from "@/lib/amc/call-outs";

/* Edit on every visit page (30 Nov 2026): one header menu; each item opens its tab and that section's own dialog. */

const read = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");
const DIR = "components/dashboard/extensions/amc-contracts";

test("a call out's details can be corrected: issue, trade and on-site contact, not the priority", () => {
  const ok = callOutActionSchema.safeParse({ action: "update_details", issue: "AC leaking in the bedroom", trade: "ac", onSiteContactName: "Maid", onSiteContactPhone: "" });
  assert.equal(ok.success, true);
  if (ok.success && ok.data.action === "update_details") assert.equal(ok.data.onSiteContactPhone, null, "blank is cleared");
  assert.equal(callOutActionSchema.safeParse({ action: "update_details", issue: "x" }).success, false, "an issue is described");
  assert.equal(callOutActionSchema.safeParse({ action: "update_details", issue: "AC leaking", priority: "emergency" }).success, false, "the priority stays as logged");
});

test("the server refuses a closed or cancelled call out and records what changed", () => {
  const server = read("lib/server/amc/call-outs.ts");
  assert.match(server, /case "update_details"/);
  assert.match(server, /its details can no longer be changed/);
  assert.match(server, /eventType: "call_out_details_changed"/);
});

test("each visit page has the Edit menu, and each item reaches its section", () => {
  const visit = read(`${DIR}/visit-page.tsx`);
  const work = read(`${DIR}/additional-work-page.tsx`);
  assert.match(visit, /<VisitEditMenu items=\{editItems\}/);
  assert.match(work, /<VisitEditMenu items=\{editItems\}/);
  /* Every key the pages request is listened for by its section. */
  const listened = [
    [`${DIR}/visit-sections.tsx`, ["ppm-crew", "ppm-client"]],
    [`${DIR}/call-out-sections.tsx`, ["call-out-crew", "call-out-details"]],
    [`${DIR}/additional-work-sections.tsx`, ["aw-crew"]],
    [`${DIR}/additional-work-page.tsx`, ["aw-finding"]],
  ] as const;
  for (const [file, keys] of listened) {
    const src = read(file);
    for (const key of keys) assert.match(src, new RegExp(`useEditRequest\\(\\s*"${key}"`), `${key} in ${file}`);
  }
  for (const key of ["ppm-crew", "ppm-client", "call-out-crew"]) assert.ok(visit.includes(`"${key}"`), `${key} requested`);
  for (const key of ["aw-finding", "aw-crew"]) assert.ok(work.includes(`"${key}"`), `${key} requested`);
});

test("the client's other date points to where the date is changed", () => {
  const sections = read(`${DIR}/visit-sections.tsx`);
  assert.match(sections, /The client asked for another date/);
  assert.match(sections, /Change the date/);
});

test("the client's other date: as a date, from the attempt or the note it was written in", async () => {
  const { openDateRequest, requestedDateOf, requestedDayText, visitActionSchema } = await import("@/lib/amc/visits");
  assert.equal(requestedDayText("2026-12-08"), "Tue, 8 Dec 2026");
  assert.equal(requestedDateOf({ requestedDate: "2026-12-08", note: null }), "2026-12-08");
  /* AMC-C-2026-0001 V2 (27 Nov 2026): asked on the client link before the date had its own column. */
  assert.equal(requestedDateOf({ note: "Test Client QA asked to reschedule on the client link, preferably Tue, 8 Dec 2026" }), "2026-12-08");
  assert.equal(requestedDateOf({ note: "Call me next week" }), null);
  const asked = { outcome: "reschedule_requested" as const, attemptedAt: "2026-11-27T06:25:09Z", note: "Preferably Tue, 8 Dec 2026", requestedDate: "2026-12-08" };
  assert.equal(openDateRequest([asked], null)?.date, "2026-12-08");
  assert.equal(openDateRequest([asked], "2026-12-08"), null, "moved to the day they asked for");
  assert.equal(openDateRequest([asked, { outcome: "confirmed", attemptedAt: "2026-11-28T06:00:00Z" }], null), null, "confirmed since");
  assert.equal(openDateRequest([asked, { outcome: "no_answer", attemptedAt: "2026-11-28T06:00:00Z" }], null)?.date, "2026-12-08", "a call with no answer leaves it open");
  assert.equal(visitActionSchema.safeParse({ action: "attempt", channel: "call", outcome: "reschedule_requested", note: null, requestedDate: "2026-12-08" }).success, true);
  assert.equal(visitActionSchema.safeParse({ action: "attempt", channel: "call", outcome: "reschedule_requested", requestedDate: "8/12/2026" }).success, false);
  assert.match(read("supabase/migrations/20261130100000_amc_visit_attempt_requested_date.sql"), /ADD COLUMN IF NOT EXISTS requested_date date/);
});
