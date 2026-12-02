import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

import { pickSlot, slotFields, slotRenewal, slotStatus } from "@/lib/amc/fsm-contract-slot";

/* 1 Dec 2026 (the user, DEV-377): the signed contract in a contract slot on its Zoho FSM client. */

const read = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");
const contract = { number: "AMC-C-2026-0009", status: "active", startDate: "2026-11-30", endDate: "2027-11-29", terminationEffectiveOn: null, grandTotal: 5312.94, renewalOutcome: null };

test("the slot: the one with this contract's number, else the first empty; contacts skip slot 3", () => {
  assert.equal(pickSlot({}, "AMC-C-2026-0009", "Companies"), 1);
  assert.equal(pickSlot({ Contract_1_No__C: "16495 (IR-03)" }, "AMC-C-2026-0009", "Companies"), 2, "slot 1 holds another contract");
  assert.equal(pickSlot({ Contract_1_No__C: "X", Contract_2_No__C: "AMC-C-2026-0009" }, "AMC-C-2026-0009", "Companies"), 2, "updated in place");
  assert.equal(pickSlot({ Contract_1_No__C: "A", Contract_2_No__C: "B" }, "AMC-C-2026-0009", "Contacts"), 4, "slot 3 is set up differently on contacts");
  const full = { Contract_1_No__C: "A", Contract_2_No__C: "B", Contract_3_No__C: "C", Contract_4_No__C: "D", Contract_5_No__C: "E" };
  assert.equal(pickSlot(full, "AMC-C-2026-0009", "Companies"), null);
});

test("the fields: number, dates, whole-dirham value, Active while it runs, renewal once known", () => {
  assert.deepEqual(slotFields(2, contract), {
    Contract_2_No__C: "AMC-C-2026-0009",
    Contract_2_Start_Date__C: "2026-11-30",
    Contract_2_End_Date__C: "2027-11-29",
    Contract_2_Value__C: 5313,
    AMC_2_Status__C: "Active",
  });
  assert.equal(slotFields(1, { ...contract, terminationEffectiveOn: "2026-12-30" }).Contract_1_End_Date__C, "2026-12-30", "an earlier last day");
  assert.equal(slotStatus("pending_initial_payment"), "Active");
  for (const s of ["expired", "terminated", "cancelled", "renewed"]) assert.equal(slotStatus(s), "Inactive", s);
  assert.equal(slotRenewal("renewed_revised_scope"), "Renewal");
  assert.equal(slotRenewal("lapsed"), "Non-Renewal");
  assert.equal(slotRenewal("under_negotiation"), null, "left as it is");
  assert.equal(slotFields(1, { ...contract, renewalOutcome: "not_renewed" }).AMC_1_Renewal__C, "Non-Renewal");
});

test("written on signing and kept in step: status, termination, renewal outcome", () => {
  assert.match(read("lib/server/amc/fsm-on-signing.ts"), /await syncContractSlot\(admin, contractId, actor\)/);
  assert.match(read("lib/server/amc/contract-state.ts"), /queueContractSlotSync\(admin, contractId, actor\)/);
  assert.match(read("lib/server/amc/renewals.ts"), /queueContractSlotSync\(admin, contractId, actor\)/);
  assert.match(read("lib/server/amc/amendments.ts"), /action\.action === "apply" \|\| action\.action === "undo" \|\| action\.action === "change_termination"/);
  const server = read("lib/server/amc/fsm-contract-slot.ts");
  assert.match(server, /const kind: SlotRecord = company\?\.id \? "Companies" : "Contacts"/, "a company client's slots are on the Company");
  assert.match(server, /if \(!\(await fsmClientWritesReady\(admin\)\)\) return \{ ok: false, state: "off"/, "nothing written while FSM is read-only");
});
