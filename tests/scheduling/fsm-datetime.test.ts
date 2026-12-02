import { test } from "node:test";
import assert from "node:assert/strict";

import { toFsmDateTime } from "@/lib/server/zoho/fsm-client";

/*
  1 Dec 2026: moving a published appointment on the board (WO4187 · AP-4945)
  failed with "Zoho FSM rejected the reschedule: Internal Server Error". The
  dialog sends toISOString() (milliseconds and Z); FSM only takes the
  +00:00 form the database hands over, which approval always used.
*/
test("the browser's toISOString form becomes FSM's form", () => {
  assert.equal(toFsmDateTime("2026-12-01T13:30:00.000Z"), "2026-12-01T13:30:00+00:00");
});

test("the database's form is left as it is", () => {
  assert.equal(toFsmDateTime("2026-12-01T13:30:00+00:00"), "2026-12-01T13:30:00+00:00");
});

test("another offset keeps the same moment", () => {
  assert.equal(toFsmDateTime("2026-12-01T17:30:00+04:00"), "2026-12-01T13:30:00+00:00");
});

test("a value that is not a date is passed on for FSM to refuse", () => {
  assert.equal(toFsmDateTime("not a date"), "not a date");
  assert.equal(toFsmDateTime(""), "");
});
