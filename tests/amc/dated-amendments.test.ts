import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

import { DATED_KINDS, waitsForItsDay } from "@/lib/amc/amendments";

/* 30 Nov 2026 (the user): amendments take effect on their date; holds end on their "until"; transfers use a client on file and Zoho FSM. */

const read = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");
const TODAY = "2026-11-30";

test("hold, resume, property change and transfer wait for a later day; today or earlier applies at once", () => {
  assert.deepEqual([...DATED_KINDS], ["hold", "resume", "property_change", "transfer"]);
  for (const kind of DATED_KINDS) {
    assert.equal(waitsForItsDay(kind, "2026-12-10", TODAY), true, `${kind} on a later day waits`);
    assert.equal(waitsForItsDay(kind, TODAY, TODAY), false, `${kind} today applies`);
    assert.equal(waitsForItsDay(kind, "2026-11-01", TODAY), false, `${kind} back-dated applies`);
    assert.equal(waitsForItsDay(kind, null, TODAY), false);
  }
  /* A termination works on its date its own way; a scope change opens a proposal now; a cancellation is today. */
  for (const kind of ["early_termination", "scope_change", "cancellation"] as const) assert.equal(waitsForItsDay(kind, "2026-12-10", TODAY), false, kind);
  assert.equal(waitsForItsDay("hold", "2026-12-10T00:00:00Z", TODAY), true, "a timestamp is read as its day");
});

test("apply refuses a change before its day; one step approves it and leaves it for that day", () => {
  const server = read("lib/server/amc/amendments.ts");
  assert.match(server, /if \(waitsForItsDay\(kind, str\(row\.effective_on\), todayInDubai\(\)\)\) \{\s+throw new ContractError\(`It takes effect on/);
  assert.match(server, /if \(waitsForItsDay\(input\.kind, effectiveOn, todayInDubai\(\)\)\) return \{ id, applied: false as const, scheduledFor: effectiveOn \}/);
});

test("on its day it is applied: on opening the contract and from the daily job", () => {
  const server = read("lib/server/amc/amendments.ts");
  assert.match(server, /export async function applyDueAmendments/);
  assert.match(server, /\.eq\("status", "approved"\)\s+\.in\("kind", \["hold", "resume", "property_change", "transfer"\]\)\s+\.lte\("effective_on", today\)/);
  assert.match(read("app/api/amc-contracts/[id]/route.ts"), /applyDueAmendments\(gate\.admin, await readAmcConfig\(gate\.admin\), \{ contractId: id \}\)/);
  assert.match(read("lib/server/amc/jobs.ts"), /renewalParts\(parts\)\.followUp \? \{ amendments: await applyDueAmendments\(admin, config\) \}/);
});

test("a hold with an until date resumes by itself on that day, once", () => {
  const server = read("lib/server/amc/amendments.ts");
  assert.match(server, /return \{ details: \{ heldFrom: str\(row\.effective_on\) \?\? today, until: str\(details\.until\) \} \}/);
  assert.match(server, /if \(!until \|\| until > today \|\| str\(details\.resumedAt\)\) continue;/);
  assert.match(server, /setContractStatus\(admin, contractId, "on_hold", "active"/);
  assert.match(server, /resumedAutomatically: true/);
});

test("property change warns of a live contract on the new property and puts the address into FSM", () => {
  const server = read("lib/server/amc/amendments.ts");
  assert.match(server, /overlapWarning: overlapWarning\(overlaps\)/);
  assert.match(server, /const fsm = await fsmStep\(\(\) => clientToFsmOnSigning\(admin, contractId, actor\)\);\s+return \{ details: \{ from: contract\.propertyLabel/);
  assert.match(read("components/dashboard/extensions/amc-contracts/contract-amendments-panel.tsx"), /Another contract on the new property/);
});

test("transfer: a client from the list or added there; the FSM link moves to them; FSM never fails the change", () => {
  const server = read("lib/server/amc/amendments.ts");
  assert.match(server, /fsm_contact_id: null,\s+fsm_contact_name: null,\s+fsm_customer_id: null/);
  assert.match(server, /prospectBecomesClient\(admin, clientId, actor/);
  assert.match(server, /async function fsmStep[\s\S]+?catch \(e\) \{\s+return \{ ok: false, state: "failed"/);
  const panel = read("components/dashboard/extensions/amc-contracts/contract-amendments-panel.tsx");
  assert.match(panel, /<ClientPicker onPick=\{pick\} onAddNew=/);
  assert.match(panel, /amcContractsService\.createCustomer\(/);
  assert.match(panel, /put into Zoho FSM when the transfer takes effect/);
});

test("replace contract: the old one ends when the new one is activated, on its start", () => {
  const server = read("lib/server/amc/amendments.ts");
  assert.match(server, /replacement: "pending", replaceFrom:/);
  assert.doesNotMatch(server, /cancelVisitsFrom\(admin, contractId, effectiveOn < today \? today : effectiveOn, "Replaced by a new contract"\)/, "not when the proposal is only opened");
  assert.match(server, /export async function endReplacedContract/);
  assert.match(read("lib/server/amc/contract-lifecycle.ts"), /endReplacedContract\(admin, String\(c\.submission_id\), input\.commencementDate/);
});

test("a transfer without a client says to pick one", async () => {
  const { amendmentRequestSchema } = await import("@/lib/amc/amendments");
  const r = amendmentRequestSchema.safeParse({ kind: "transfer", reason: "Sold", effectiveOn: "2026-12-01", to: { customerName: "Typed only", role: "owner" } });
  assert.equal(r.success, false);
  assert.match(r.error?.issues[0]?.message ?? "", /Choose the new owner or tenant from the client list/);
});

test("a scope change's proposal is not flagged as overlapping the contract it amends", () => {
  assert.match(read("app/api/amc-submissions/approval/route.ts"), /excludeContractId: dates\?\.document_options\?\.amendmentOf\?\.contractId \?\? null/);
  assert.match(read("components/dashboard/extensions/amc-contracts/contract-amendments-panel.tsx"), /If the new proposal is never activated, this contract does not end\./);
});

test("replace contract draft: free lines stay free, the term ends the day before its anniversary, the ending says replaced", () => {
  const server = read("lib/server/amc/amendments.ts");
  assert.match(server, /const free = e\.basePrice === null && Number\(e\.contractedPrice \?\? 0\) === 0;/);
  assert.match(server, /const endDate = anniversary \? addDays\(anniversary, -1\) : contract\.endDate;/);
  assert.match(server, /replacedBy: replacement \? \(str\(replacement\.replacedBy\) \?\? "a new contract"\) : null/);
  assert.match(read("components/dashboard/extensions/amc-contracts/contract-detail.tsx"), /`Ending \$\{formatContractDate\(data\.ending\.effectiveOn\)\}: replaced by \$\{data\.ending\.replacedBy\}`/);
});
