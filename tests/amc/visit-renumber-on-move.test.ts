import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

import { visitRenumbering } from "@/lib/amc/ppm";

/* 1 Dec 2026 (the user, AMC-C-2026-0009): Visit 1 moved past visits 2-7 kept its number. A move renumbers the planned visits by date. */

const read = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");

test("moved past the others, the planned visits are numbered by date again", () => {
  const v = (id: string, visitNo: number, targetDate: string, status = "scheduled") => ({ id, visitNo, targetDate, status: status as "scheduled" });
  /* V1 moved from 30 Nov to 3 Dec, V2-V3 still on 30 Nov. */
  const moves = visitRenumbering([v("a", 1, "2026-12-03"), v("b", 2, "2026-11-30"), v("c", 3, "2026-11-30")]);
  assert.deepEqual(Object.fromEntries(moves), { a: 3, b: 1, c: 2 });
  /* A done visit keeps its number: its job sheet and report carry it. */
  const done = visitRenumbering([v("a", 1, "2026-12-03", "completed"), v("b", 2, "2026-11-30"), v("c", 3, "2026-11-30")]);
  assert.equal(done.has("a"), false);
});

test("every date move renumbers: the board's place and move, the schedule's move, a hold's new dates", () => {
  const visits = read("lib/server/amc/visits.ts");
  assert.match(visits, /if \(action\.action === "place" \|\| action\.action === "move"\) \{[\s\S]+?renumberVisits\(admin, contractId\)/);
  assert.match(read("lib/server/amc/ppm.ts"), /new Set\(\["add", "remove", "club", "club_overlapping", "separate", "move"\]\)/);
  assert.match(read("lib/server/amc/amendments.ts"), /New dates, so the numbers follow them again[\s\S]+?renumberVisits\(admin, contractId\)/);
});
