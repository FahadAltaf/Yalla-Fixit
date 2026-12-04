import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  checklistActionSchema,
  checklistRows,
  checklistProblems,
  lineItems,
  matchItem,
  movedOrder,
  parseChecklistPaste,
  proves,
  rowSaveActions,
  servicesToCopy,
  visitChecklist,
  type ChecklistItem,
  type ChecklistLine,
} from "@/lib/amc/ppm-checklist";
import { buildServiceReportModel, checklistGroups, type ServiceReportFacts } from "@/lib/amc/service-report";

/*
  2 Dec 2026 (the user, item 13): "PPM checklist in our app: one tick per
  item with a photo as proof, editable per contract by the coordinator, and
  a PPM report for the client."
*/

const read = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");
const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const item = (n: number, serviceId: string, label: string, extra: Partial<ChecklistItem> = {}): ChecklistItem => ({
  id: ID(n),
  serviceId,
  label,
  category: null,
  photoRequired: true,
  sortOrder: n,
  active: true,
  ...extra,
});
const AC: ChecklistLine = { id: ID(100), serviceId: "ac", serviceLabel: "Air conditioning PPM and service" };
const PLUMB: ChecklistLine = { id: ID(101), serviceId: "plumbing", serviceLabel: "Plumbing" };
const items = [item(1, "ac", "Clean the filters"), item(2, "ac", "Check the drain line", { photoRequired: false }), item(3, "plumbing", "Check for leaks"), item(4, "ac", "Old item", { active: false })];

test("a contract copies only the services it has no item for, a switched-off item included", () => {
  assert.deepEqual(servicesToCopy(["ac", "plumbing", "ac"], [{ serviceId: "ac" }]), ["plumbing"]);
  assert.deepEqual(servicesToCopy(["ac"], []), ["ac"]);
});

test("a line answers its service's active items, in order", () => {
  assert.deepEqual(lineItems(AC, items).map((i) => i.label), ["Clean the filters", "Check the drain line"]);
});

test("a check is matched to its item by id, else by its line and wording", () => {
  assert.equal(matchItem({ contractItemId: ID(1), lineId: AC.id, label: "anything" }, [AC], items)?.id, ID(1));
  assert.equal(matchItem({ contractItemId: null, lineId: AC.id, label: " clean the FILTERS " }, [AC], items)?.id, ID(1));
  /* An item of another service is never matched to this line. */
  assert.equal(matchItem({ contractItemId: ID(3), lineId: AC.id, label: "Check for leaks" }, [AC], items), null);
  assert.equal(matchItem({ contractItemId: null, lineId: AC.id, label: "My own check" }, [AC], items), null);
});

test("the visit's checklist: saved checks first, then every item not answered, open", () => {
  const list = visitChecklist([AC, PLUMB], items, [{ contractItemId: ID(1), lineId: AC.id, label: "Clean the filters", result: "ok" }, { lineId: null, label: "Gate checked", result: "ok" }]);
  assert.deepEqual(
    list.map((c) => [c.label, c.result, c.photoRequired]),
    [
      ["Clean the filters", "ok", true],
      ["Gate checked", "ok", false],
      ["Check the drain line", null, false],
      ["Check for leaks", null, true],
    ],
  );
  /* An open item's group defaults to its service. */
  assert.equal(list[3].category, "Plumbing");
});

test("a photo proves a check when taken for its item, on its line", () => {
  assert.equal(proves({ contractItemId: ID(1), lineId: AC.id }, { contractItemId: ID(1), lineId: AC.id }), true);
  assert.equal(proves({ contractItemId: ID(1), lineId: null }, { contractItemId: ID(1), lineId: AC.id }), true);
  assert.equal(proves({ contractItemId: ID(1), lineId: PLUMB.id }, { contractItemId: ID(1), lineId: AC.id }), false);
  assert.equal(proves({ contractItemId: ID(2), lineId: AC.id }, { contractItemId: ID(1), lineId: AC.id }), false);
  assert.equal(proves({ contractItemId: null, lineId: AC.id }, { contractItemId: null, lineId: AC.id }), false);
});

test("submitting needs every item ticked and a photo where the item asks", () => {
  const lines = [{ ...AC, outcome: "completed" }, { ...PLUMB, outcome: "completed" }];
  const none = checklistProblems({ lines, items, checks: [], photos: [] });
  assert.equal(none.length, 1);
  assert.match(none[0], /Tick every checklist item \(3 left/);

  const ticked = [
    { contractItemId: ID(1), lineId: AC.id, label: "Clean the filters", result: "ok" },
    { contractItemId: ID(2), lineId: AC.id, label: "Check the drain line", result: "ok" },
    { contractItemId: ID(3), lineId: PLUMB.id, label: "Check for leaks", result: "not_applicable" },
  ];
  const noPhoto = checklistProblems({ lines, items, checks: ticked, photos: [] });
  assert.deepEqual(noPhoto, ["Add a photo for every checklist item that needs one (Clean the filters)"]);
  assert.deepEqual(checklistProblems({ lines, items, checks: ticked, photos: [{ contractItemId: ID(1), lineId: AC.id }] }), []);
});

test("a phone that does not send the item id still ticks by wording", () => {
  const lines = [{ ...AC, outcome: "completed" }];
  const checks = [
    { lineId: AC.id, label: "Clean the filters", result: "ok" },
    { lineId: AC.id, label: "Check the drain line", result: "fault" },
  ];
  assert.deepEqual(checklistProblems({ lines, items, checks, photos: [{ contractItemId: ID(1), lineId: AC.id }] }), []);
});

test("a trade not done at all is not asked for its checklist", () => {
  assert.deepEqual(checklistProblems({ lines: [{ ...AC, outcome: "not_completed" }], items, checks: [], photos: [] }), []);
});

test("no contract items: nothing changes for the sheet", () => {
  assert.deepEqual(checklistProblems({ lines: [{ ...AC, outcome: "completed" }], items: [], checks: [], photos: [] }), []);
  assert.deepEqual(visitChecklist([AC], [], []), []);
});

test("a pasted list: one item per line, groups, bullets and blanks dropped", () => {
  assert.deepEqual(parseChecklistPaste("Indoor unit | Clean the filters\n\n- Check the thermostat\n2. Outdoor unit\tClean the coil\n  •  Test the remote  "), [
    { label: "Clean the filters", category: "Indoor unit" },
    { label: "Check the thermostat", category: null },
    { label: "Clean the coil", category: "Outdoor unit" },
    { label: "Test the remote", category: null },
  ]);
});

test("a pasted list: a number or letter after the group is dropped too, a dotted word is kept", () => {
  assert.deepEqual(parseChecklistPaste("Strainer | 1. Isolate the valves\nStrainer\t2) Open the strainer\nb. Clean the mesh\ne.g. check the gauge"), [
    { label: "Isolate the valves", category: "Strainer" },
    { label: "Open the strainer", category: "Strainer" },
    { label: "Clean the mesh", category: null },
    { label: "e.g. check the gauge", category: null },
  ]);
});

test("fixed-frequency services (planned like PPM) get a checklist", () => {
  const src = read("lib/server/amc/ppm-checklists.ts");
  assert.match(src, /const CHECKLIST_FREQUENCIES = new Set\(\["ppm", "fixed", "weekly"\]\)/);
  assert.match(src, /CHECKLIST_FREQUENCIES\.has\(s\.frequencyType\)/);
});

test("moving an item swaps it with its neighbour among its service's active items", () => {
  const list = [item(1, "ac", "A", { sortOrder: 0 }), item(2, "ac", "B", { sortOrder: 1 }), item(3, "ac", "C", { sortOrder: 2 }), item(4, "plumbing", "P", { sortOrder: 0 })];
  assert.deepEqual(movedOrder(list, ID(2), "up"), [
    { id: ID(2), sortOrder: 0 },
    { id: ID(1), sortOrder: 1 },
  ]);
  assert.deepEqual(movedOrder(list, ID(1), "up"), []);
  assert.deepEqual(movedOrder(list, ID(3), "down"), []);
});

test("the change schema", () => {
  assert.equal(checklistActionSchema.safeParse({ action: "add", serviceId: "ac", label: "Clean", category: "" }).success, true);
  assert.equal(checklistActionSchema.safeParse({ action: "add", serviceId: "ac", label: "  " }).success, false);
  assert.equal(checklistActionSchema.safeParse({ action: "import", serviceId: "ac", items: [] }).success, false);
  assert.equal(checklistActionSchema.safeParse({ action: "move", id: ID(1), direction: "sideways" }).success, false);
  assert.equal(checklistActionSchema.safeParse({ action: "reset", serviceId: "ac" }).success, true);
});

test("the PPM report: checks under their service, with the photos that prove them", () => {
  const facts: ServiceReportFacts = {
    kind: "visit",
    ref: "Visit 1 of 4",
    contractNumber: "AMC-C-2026-0001",
    customerName: "Client",
    propertyLabel: "Villa 1",
    work: "Air conditioning",
    arrivedAt: null,
    completedAt: null,
    outcome: null,
    signedBy: null,
    lines: [],
    findings: null,
    notes: null,
    checklist: [
      { label: "Clean the filters", result: "ok", note: null, service: "Air conditioning", photos: [{ url: "https://x/1.jpg", caption: null }] },
      { label: "Check for leaks", result: "fault", note: "Under the sink", service: "Plumbing", photos: [] },
    ],
    materials: [],
    pending: [],
    further: [],
    photos: [],
    closing: null,
  };
  assert.deepEqual(checklistGroups(facts.checklist).map((g) => [g.service, g.items.length]), [
    ["Air conditioning", 1],
    ["Plumbing", 1],
  ]);
  const blocks = buildServiceReportModel(facts).blocks;
  const proof = blocks.find((b) => b.kind === "photos");
  assert.ok(proof && proof.kind === "photos");
  assert.deepEqual(proof.items.map((p) => p.label), ["Clean the filters"]);
  /* The details at the top, then one table per service. */
  assert.equal(blocks.filter((b) => b.kind === "table").length, 3);
});

test("the migration is additive, and the tables are server-only", () => {
  const sql = read("supabase/migrations/20261203100000_amc_ppm_checklists.sql");
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.amc_ppm_checklist_templates/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.amc_contract_checklist_items/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS contract_item_id uuid/);
  assert.match(sql, /REVOKE ALL ON public\.amc_contract_checklist_items FROM anon, authenticated/);
  assert.doesNotMatch(sql, /^\s*(DROP|DELETE|UPDATE|TRUNCATE)\b/m);
});

test("the job sheet, photos, phone and report are wired to the checklist", () => {
  const sheets = read("lib/server/amc/job-sheets.ts");
  assert.match(sheets, /checklistProblems\(/, "submitting checks the contract's checklist");
  assert.match(sheets, /contract_item_id: item\?\.id \?\? null/, "a saved check keeps its item");
  assert.match(sheets, /contract_item_id: input\.checklistItemId/, "a photo keeps the item it proves");
  assert.match(sheets, /filter\(\(p\) => !str\(p\.contract_item_id\)\)/, "proof photos show with their item in the report, not twice");

  const sync = read("lib/server/amc/mobile-sync.ts");
  assert.match(sync, /const PPM_PAYLOAD = "p7\|"/, "phones holding the old shape fetch the visit again");
  assert.match(sync, /amc_contract_checklist_items/, "a checklist change moves the visit's version");
  assert.match(sync, /checklistItemId: m\.payload\.checklist_item_id/);
  assert.match(read("lib/amc/mobile-sync.ts"), /checklist_item_id: uuid\.nullable\(\)\.optional\(\)/);

  assert.match(read("components/amc/contracts/contract-detail.tsx"), /<ContractChecklists contractId=\{contract\.id\} \/>/);
  assert.match(read("components/amc/configuration/amc-configuration-page.tsx"), /<PpmChecklistTemplates \/>/);
  /* The contract's list is changed by whoever changes its schedule. */
  assert.match(read("app/api/amc-contracts/[id]/checklists/route.ts"), /requireManagedContract\(gate, id, "write"\)/);
});

test("the contract's list: the same item on several services is one row, tagged with them", () => {
  const list = [
    item(1, "ac", "Check the isolator"),
    item(2, "electrical", "check the isolator ", { photoRequired: false }),
    item(3, "ac", "Clean the filters"),
    item(4, "plumbing", "Check the isolator"),
  ];
  const rows = checklistRows(["ac", "electrical", "plumbing"], list);
  assert.deepEqual(rows.map((r) => [r.label, r.serviceIds, r.allServices, r.photoRequired]), [
    ["Check the isolator", ["ac", "electrical", "plumbing"], true, true],
    ["Clean the filters", ["ac"], false, true],
  ]);
  assert.equal(checklistRows(["ac"], [item(5, "ac", "X", { category: "Indoor" }), item(6, "ac", "X")]).length, 2, "a different group is another row");
});

test("saving a row: kept services updated, dropped ones removed, new ones added; all services is one add each", () => {
  const value = { label: "Check the isolator", category: null, photoRequired: true };
  assert.deepEqual(rowSaveActions(null, ["ac", "plumbing"], value), [
    { action: "add", serviceId: "ac", ...value },
    { action: "add", serviceId: "plumbing", ...value },
  ]);
  const row = { items: [item(1, "ac", "Check the isolator"), item(2, "electrical", "Check the isolator")] };
  assert.deepEqual(rowSaveActions(row, ["ac", "plumbing"], value), [
    { action: "update", id: ID(1), ...value },
    { action: "remove", id: ID(2) },
    { action: "add", serviceId: "plumbing", ...value },
  ]);
  for (const a of rowSaveActions(row, ["ac"], value)) assert.ok(checklistActionSchema.safeParse(a).success, "the route accepts every change");
});

test("the contract's tab is one list: no paste, no reordering", () => {
  const editor = read("components/amc/contracts/ppm-checklist-editor.tsx");
  const contract = editor.slice(editor.indexOf("export function ContractChecklists"));
  assert.doesNotMatch(contract, /PasteDialog|Paste a list/);
  assert.doesNotMatch(editor, /action: "move"|ArrowUp|ArrowDown/);
  assert.match(contract, /All services/);
});
