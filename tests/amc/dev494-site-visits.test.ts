import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

/* DEV-494 on site visits (26 Nov 2026): the client's pass upload link, and the Access buttons shown once. */
const read = (f: string) => readFileSync(path.join(process.cwd(), f), "utf8");

test("the link table takes site visits (live-safe migration)", () => {
  const sql = read("supabase/migrations/20261126110000_amc_client_links_site_visits.sql").split(/\r?\n/).filter((l) => !l.trim().startsWith("--")).join("\n");
  assert.match(sql, /CHECK \(entity_type IN \('visit', 'assessment'\)\)/);
  assert.doesNotMatch(sql, /\bDROP TABLE\b|\bDELETE FROM\b|\bUPDATE\b/i);
});

test("a site visit link uploads to the site visit, tells whoever booked it, and cannot confirm a visit", () => {
  const src = read("lib/server/amc/client-links.ts");
  const make = src.slice(src.indexOf("export async function createSiteVisitClientLink"));
  assert.match(make, /entity_type: "assessment"/);
  assert.match(make, /purpose: "access_upload"/);
  assert.match(make, /already completed/, "no link for a finished site visit");
  /* 27 Nov 2026: one upload for both, aimed by passTarget. */
  const target = src.slice(src.indexOf("async function passTarget"), src.indexOf("const passLabel"));
  assert.match(target, /entity_type === "assessment"[\s\S]*level: "site_visit"/);
  const upload = src.slice(src.indexOf("export async function uploadVisitPass"));
  assert.match(upload, /level: t\.level/);
  assert.match(upload, /category: "Gate pass"/, "it shows among the site visit's passes");
  /* 27 Nov 2026: only a planned visit is confirmed on a link (call outs and additional work take pass links too). */
  assert.match(src, /link\.purpose !== "visit_confirmation" \|\| link\.entity_type !== "visit"/);
  assert.match(src, /tell: \[\.\.\.new Set\(\[a\.createdBy, enquiryOwner\]/);
});

test("the Access card shows Add rule / Add pass once, with Ask client for pass on a site visit; the link can be copied alone", () => {
  for (const f of ["components/dashboard/extensions/amc-contracts/access-card.tsx", "components/dashboard/extensions/amc-contracts/visit-sections.tsx"]) {
    const src = read(f);
    const empty = src.slice(src.indexOf('title="Nothing needed for access"') - 200, src.indexOf('title="Nothing needed for access"') + 250);
    assert.doesNotMatch(empty, /Add pass|Add rule/, `${f}: no second set of buttons in the empty box`);
  }
  assert.match(read("components/dashboard/extensions/amc-contracts/access-card.tsx"), /<ClientLinkButton siteVisitId=\{assessmentId\} purpose="access_upload" label="Ask client for pass"/);
  const button = read("components/dashboard/extensions/amc-contracts/client-link-button.tsx");
  assert.match(button, /Copy link/);
  assert.match(button, /\/api\/amc-contracts\/assessments\/\$\{encodeURIComponent\(siteVisitId\)\}\/client-link/);
});

test("a pass from the client waits for the coordinator: marked pending on both visits and site visits", () => {
  const src = read("lib/server/amc/client-links.ts");
  /* One upload path for visits and site visits (27 Nov 2026). */
  assert.equal((src.match(/await markPending\(admin, /g) ?? []).length, 1);
  assert.match(src, /update\(\{ access_status: "pending" \}\)/);
});

/* 27 Nov 2026: several passes, each with what it is and until when; the building's rules from the client. */
test("each client pass carries its type and end date and is tied to the property's rule; the team is told once", () => {
  const src = read("lib/server/amc/client-links.ts");
  const upload = src.slice(src.indexOf("export async function uploadVisitPass"), src.indexOf("export async function finishClientPasses"));
  assert.match(upload, /expiresOn: meta\?\.validUntil \|\| null/, "the end date is the pass's valid-until");
  assert.match(upload, /\.eq\("access_type", meta\.accessType\)/, "tied to the rule of its type");
  assert.match(upload, /if \(!input\.quiet\)/, "quiet while several are sent");
  const rules = src.slice(src.indexOf("export async function addClientAccessRules"));
  assert.match(rules, /createAccessRule\(/);
  assert.match(rules, /Added by \$\{who\} \(client\) on the link/, "a rule says it came from the client");
  const route = read("app/api/amc-visit-link/[token]/route.ts");
  assert.match(route, /action: z\.literal\("rules"\)/);
  assert.match(route, /action: z\.literal\("finish"\)/);
});

test("the client page checks its passes and rules before sending", async () => {
  const { passesProblem, ruleBody, newPass, newRule } = await import("@/app/amc-visit/[token]/client-passes");
  const file = { name: "pass.pdf" } as unknown as File;
  assert.match(passesProblem([newPass()], [])!, /Add a pass/);
  assert.equal(passesProblem([{ ...newPass(), file }], []), null);
  assert.match(passesProblem([{ ...newPass("other"), file }], [])!, /"Other" pass is/);
  assert.equal(passesProblem([{ ...newPass("other"), file, label: "Parking permit" }], []), null);
  assert.match(passesProblem([{ ...newPass(), label: "Gate pass" }], [])!, /Choose the file/);
  assert.equal(passesProblem([newPass()], [newRule()]), null, "rules alone are fine");
  assert.match(passesProblem([newPass()], [{ ...newRule(), permittedFrom: "08:00" }])!, /both times/);
  assert.deepEqual(ruleBody({ ...newRule(), issuer: " Emaar ", leadTimeDays: "3", permittedDays: [5, 0], permittedFrom: "08:00", permittedTo: "17:00" }), {
    accessType: "community_gate_pass",
    issuer: "Emaar",
    leadTimeDays: 3,
    permittedDays: [0, 5],
    permittedFrom: "08:00",
    permittedTo: "17:00",
    parking: null,
    contactName: null,
    contactPhone: null,
    notes: null,
  });
});

