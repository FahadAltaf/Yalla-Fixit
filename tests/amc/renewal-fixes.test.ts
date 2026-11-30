import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

import { buildRenewalDraft, renewalBlockedReason, renewalProposalBlocks } from "@/lib/amc/renewal";
import { CONFIG_VIEWS, HIDDEN_CONFIG_VIEWS } from "@/components/dashboard/extensions/amc/configuration/config-fields";

/* 30 Nov 2026 (the user): renewal from today, a rejected proposal does not block, the outcome on activation, the settings shown again. */

const read = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");
const source = {
  id: "c1",
  startDate: "2025-11-15",
  endDate: "2026-11-14",
  customer: { customerName: "Test" },
  property: { unitType: "apartment" },
  accountManagers: [],
  discountPercent: 0,
  entitlements: [
    { serviceId: "ac-ppm", serviceLabel: "AC PPM", entitlementType: "visits" as const, callOutClass: null, units: 2, frequency: 4, includedQuantity: 4, usedQuantity: 0, basePrice: 200, contractedPrice: 1600 },
  ],
};

test("a contract that has already ended is renewed from today; one still running from the day after it ends", () => {
  const ended = buildRenewalDraft(source, ["ac-ppm"], 5, "2026-11-30");
  assert.equal(ended.customer.startDate, "2026-11-30", "AMC-C-2026-0005 ended 14/11: from today, not 15/11");
  assert.equal(ended.customer.endDate, "2027-11-29", "twelve months, ending the day before");
  const running = buildRenewalDraft({ ...source, endDate: "2026-12-14" }, ["ac-ppm"], 5, "2026-11-30");
  assert.equal(running.customer.startDate, "2026-12-15");
  assert.equal(buildRenewalDraft(source, ["ac-ppm"], 5).customer.startDate, "2026-11-15", "without today, as before");
});

test("a rejected renewal proposal no longer blocks a new one; a live one does", () => {
  assert.equal(renewalProposalBlocks("proposal_rejected"), false);
  for (const s of ["draft", "awaiting_approval", "approved", "proposal_sent", "proposal_approved", "contract_sent", "signed"]) assert.equal(renewalProposalBlocks(s), true, s);
  assert.equal(renewalProposalBlocks(null), false);
  assert.equal(renewalBlockedReason({ status: "active", renewedByContractId: null, hasRenewalProposal: renewalProposalBlocks("proposal_rejected") }), null);
  const server = read("lib/server/amc/contracts.ts");
  assert.match(server, /update\(\{ renewal_of_contract_id: null, document_options: \{ \.\.\.options, renewal: \{ \.\.\.renewal, supersededRenewalOf: contractId/);
  assert.match(read("app/api/amc-contracts/[id]/route.ts"), /!renewalProposalBlocks\(renewalResult\.data\?\.status\)/);
});

test("the renewal outcome is recorded when the new contract is activated, and by the daily job as before", () => {
  assert.match(read("lib/server/amc/contract-lifecycle.ts"), /recordRenewedOutcome\(admin, String\(c\.renewed_from_contract_id\), contractId, actor\)/);
  const renewals = read("lib/server/amc/renewals.ts");
  assert.match(renewals, /export async function recordRenewedOutcome/);
  assert.match(renewals, /if \(await recordRenewedOutcome\(admin, id, successor, system\)\) result\.renewed \+= 1;/);
});

test("the renewal settings are a visible tab of AMC configuration", () => {
  const view = CONFIG_VIEWS.find((v) => v.value === "renewals");
  assert.ok(view, "a Renewals tab");
  assert.deepEqual([...view!.sections], ["renewals"]);
  assert.equal(HIDDEN_CONFIG_VIEWS.has("renewals"), false);
  assert.ok(!CONFIG_VIEWS.find((v) => v.value === "delivery")!.sections.includes("renewals" as never), "not twice");
});
