import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

import { siteVisitMissing } from "@/lib/amc/site-visit-address";
import { ALWAYS_COVERED_SERVICE_IDS, coveredFirst, withAlwaysCovered } from "@/lib/amc/covered-services";
import { SUSPENDED_SERVICE_IDS, getAmcSettingsDefaults, servicesForProperty } from "@/components/dashboard/extensions/amc/amc-settings";

/* 1 Dec 2026: the list before the team starts creating contracts. */

const read = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");

test("1. the Client ID is optional on the proposal", () => {
  assert.match(read("components/dashboard/extensions/amc/amc-types.ts"), /customerId: z\.string\(\)\.trim\(\)\.max\(60\)\.default\(""\)/);
});

test("2. no built-up or plot area on an AMC property, and a site visit never waits for one", () => {
  assert.deepEqual(siteVisitMissing({ unit_label: "Unit 1", building_name: "Tower", property_type: "apartment", bedrooms: 2, built_up_area_sqft: null }), []);
  assert.match(read("components/dashboard/extensions/amc-contracts/address-dialog.tsx"), /\n\s+hideAreas\n/);
});

test("3. any end date: only an end before the start is refused; activation keeps a period that is not whole months", () => {
  assert.match(read("app/api/amc-submissions/approval/route.ts"), /dates\.customer\.endDate <= dates\.customer\.startDate/);
  assert.doesNotMatch(read("components/dashboard/extensions/amc/index.tsx"), /The term is at least/);
  assert.match(read("lib/server/amc/contract-lifecycle.ts"), /any other\s+period keeps its length in days/);
});

test("5. proposals are priced as typed: no rate card, no reason", () => {
  const rc = read("lib/server/amc/rate-card.ts");
  assert.match(rc, /export const PROPOSAL_RATE_CARD_ON = false;/);
  for (const f of ["app/api/amc-submissions/route.ts", "lib/server/amc/business.ts", "lib/server/amc/enquiry-proposal.ts", "app/api/amc-proposal-rules/route.ts"]) assert.match(read(f), /proposalRateCard\(admin\)/, f);
  assert.match(read("app/api/amc-submissions/approval/route.ts"), /PROPOSAL_RATE_CARD_ON \? \(aboveCardProblem/);
});

test("6. no preferred months or days on the proposal", () => {
  assert.match(read("components/dashboard/extensions/amc/components/service-scope-button.tsx"), /\n\s+hidePlanning\n/);
});

test("7. hotline and call outs: always in, free, first on the contract", () => {
  assert.deepEqual([...ALWAYS_COVERED_SERVICE_IDS], ["helpdesk", "emergency", "non-emergency"]);
  const rows = withAlwaysCovered([{ serviceId: "ac-ppm", included: true, units: 2, frequency: 4, basePrice: 100 }, { serviceId: "emergency", included: false, units: 1, frequency: 1 }]);
  assert.deepEqual(rows.map((r) => [r.serviceId, r.included, r.free ?? false]), [["ac-ppm", true, false], ["emergency", true, true], ["helpdesk", true, true], ["non-emergency", true, true]]);
  assert.deepEqual(coveredFirst(rows).map((r) => r.serviceId), ["emergency", "helpdesk", "non-emergency", "ac-ppm"]);
  assert.match(read("components/dashboard/extensions/amc/amc-pricing.ts"), /isAlwaysCovered\(service\.id\) \? "Covered"/);
});

test("8. fire and life safety, gas detection, manpower and pool switched off; pest control kept; AC renamed", () => {
  const offered = servicesForProperty(getAmcSettingsDefaults(), "villa");
  const ids = offered.map((s) => s.id);
  for (const id of SUSPENDED_SERVICE_IDS) assert.ok(!ids.includes(id), id);
  assert.ok(ids.includes("pest-control"));
  assert.equal(offered.find((s) => s.id === "ac-ppm")?.label, "Air conditioning PPM and service");
  assert.equal(servicesForProperty({ services: [{ ...getAmcSettingsDefaults().services.find((s) => s.id === "ac-ppm")!, label: "AC Service (PPM)" }] }).at(0)?.label, "Air conditioning PPM and service", "a saved old name too");
});

test("10. the contract before approval, as a PDF marked Draft", () => {
  assert.match(read("components/dashboard/extensions/amc/amc-preview-dialog.tsx"), /Draft contract \(PDF\)/);
  assert.match(read("components/dashboard/extensions/amc/amc-pdf-utils.tsx"), /if \(watermark\) drawWatermark\(pdf, watermark, PAGE_W_MM, PAGE_H_MM\)/);
  assert.match(read("components/dashboard/extensions/amc/use-amc-actions.tsx"), /draft \? "DRAFT" : undefined/);
});

test("11. a crew change reaches the published day too, not only its open draft", () => {
  const link = read("lib/server/amc/schedule-link.ts");
  assert.match(link, /\.or\("is_current\.eq\.true,status\.eq\.published", \{ referencedTable: "schedule_versions" \}\)/);
  assert.match(link, /for \(const versionId of targets\)/);
});
