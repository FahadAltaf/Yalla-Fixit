import { test } from "node:test";
import assert from "node:assert/strict";

import { confirmationLabel, confirmationShortLabel } from "@/lib/amc/visits";

/* 27 Nov 2026: a client who asked for another date on the link left the visit reading "Awaiting the client". */
test("a visit whose client last asked for another date says so; other states read as before", () => {
  const at = (minute: number) => `2026-11-27T06:${String(minute).padStart(2, "0")}:00Z`;
  assert.equal(confirmationLabel(null, []), "Not requested yet");
  assert.equal(confirmationLabel("pending", [{ outcome: "message_sent", attemptedAt: at(1) }]), "Awaiting the client");
  assert.equal(confirmationLabel("pending", [{ outcome: "message_sent", attemptedAt: at(1) }, { outcome: "reschedule_requested", attemptedAt: at(2) }]), "Client asked for another date");
  assert.equal(
    confirmationLabel("pending", [{ outcome: "reschedule_requested", attemptedAt: at(2) }, { outcome: "message_sent", attemptedAt: at(3) }]),
    "Client asked for another date",
    "a request sent since is not an answer",
  );
  assert.equal(confirmationLabel("confirmed", [{ outcome: "reschedule_requested", attemptedAt: at(2) }]), "Confirmed by the client");
  assert.equal(confirmationLabel("no_answer", []), "No answer after the attempts");
});

/* 3 Dec 2026: a stat tile has room for one line; the short words stay under 15 characters. */
test("the tile words are short and follow the same states", () => {
  const at = (minute: number) => `2026-11-27T06:${String(minute).padStart(2, "0")}:00Z`;
  const cases: Array<[string | null, string]> = [[null, "Not asked"], ["pending", "Awaiting"], ["confirmed", "Confirmed"], ["declined", "Declined"], ["no_answer", "No answer"]];
  for (const [state, want] of cases) assert.equal(confirmationShortLabel(state, []), want);
  assert.equal(confirmationShortLabel("pending", [{ outcome: "reschedule_requested", attemptedAt: at(2) }]), "New date asked");
  for (const [state] of cases) assert.ok(confirmationShortLabel(state, []).length <= 14);
});
