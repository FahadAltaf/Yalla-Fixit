import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

/*
  2 Dec 2026 (the user): "are we not showing technician that have already
  assigned? because we change the logic that we should also show those that
  have been assigned". DEV-490 for the site visit inspector, as the crew
  picker: already booked = listed, marked and pickable; on leave = listed
  but blocked.
*/

const read = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");

test("the inspector search keeps booked people, with what they are on", () => {
  const server = read("lib/server/amc/visits.ts");
  const fn = server.slice(server.indexOf("export async function availableInspectors"), server.indexOf("export async function crewFitsForSlot"));
  assert.doesNotMatch(fn, /busy \+= 1;\s*continue;/);
  assert.match(fn, /technicians\.push\(\{[^}]*booked, onLeave: onLeave\.has\(fsmId\)/);
  assert.match(fn, /staff\.push\(\{[^}]*booked \}\)/);
});

test("the picker marks them, lets a booked one be picked and blocks one on leave", () => {
  const picker = read("components/dashboard/extensions/amc-contracts/assessor-picker.tsx");
  assert.doesNotMatch(picker, /not shown/);
  assert.match(picker, /Already booked/);
  assert.match(picker, /On leave/);
  /* Ready for a booked pick, not for one on leave. */
  assert.match(picker, /if \(t\.userId && !t\.onLeave\) map\.set\(t\.userId, t\.booked\)/);
  assert.match(picker, /onReadyChange\?\.\(chosenPickable\)/);
  assert.match(picker, /if \(t\.onLeave\) return;/);
});
