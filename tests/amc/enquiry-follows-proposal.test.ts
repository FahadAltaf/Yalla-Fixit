import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

import { ENQUIRY_STAGE, enquiryStageFollowing, lostReasonFrom, stageFromProposal, type ProposalFacts } from "@/lib/amc/enquiries";

/*
  2 Dec 2026 (the user): "make sure enquiry stages should also be change
  according to their step, like creating proposal, won, lost etc".
*/

const read = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");
/* The stage list configured on live (2 Dec 2026). */
const STAGES = [
  "New Enquiry",
  "Contacted",
  "Qualified",
  "Details Captured",
  "Site Visit Scheduled",
  "Proposal Preparation",
  "Proposal Submitted",
  "Under Negotiation",
  "Awaiting Decision",
  "Won",
  "Lost",
  "On Hold",
];
const p = (status: string, extra: Partial<ProposalFacts> = {}): ProposalFacts => ({ status, currentVersion: 1, clientAnswer: null, rejectedReason: null, ...extra });

test("each proposal step stands for a stage", () => {
  assert.equal(stageFromProposal(p("draft")), ENQUIRY_STAGE.proposalPreparation);
  assert.equal(stageFromProposal(p("awaiting_approval")), ENQUIRY_STAGE.proposalPreparation);
  assert.equal(stageFromProposal(p("approved")), ENQUIRY_STAGE.proposalPreparation);
  assert.equal(stageFromProposal(p("proposal_sent")), "Proposal Submitted");
  assert.equal(stageFromProposal(p("proposal_rejected", { clientAnswer: "revision_requested" })), "Under Negotiation");
  /* Before the answer column (20261007150000) a change request is read from the reason. */
  assert.equal(stageFromProposal(p("proposal_rejected", { rejectedReason: "Revision requested: add a unit" })), "Under Negotiation");
  assert.equal(stageFromProposal(p("draft", { currentVersion: 2 })), "Under Negotiation");
  assert.equal(stageFromProposal(p("proposal_sent", { currentVersion: 2 })), "Awaiting Decision");
  assert.equal(stageFromProposal(p("proposal_approved")), "Awaiting Decision");
  assert.equal(stageFromProposal(p("contract_sent")), "Awaiting Decision");
  assert.equal(stageFromProposal(p("signed")), ENQUIRY_STAGE.won);
  assert.equal(stageFromProposal(p("proposal_rejected", { clientAnswer: "rejected", rejectedReason: "Too expensive" })), ENQUIRY_STAGE.lost);
  assert.equal(stageFromProposal(p("cancelled")), null);
});

test("the enquiry only moves forward, to Lost from any open stage, and never out of Won, Lost or On Hold", () => {
  assert.equal(enquiryStageFollowing(STAGES, "Site Visit Scheduled", "Proposal Preparation"), "Proposal Preparation");
  assert.equal(enquiryStageFollowing(STAGES, "Proposal Preparation", "Won"), "Won");
  /* A revision does not send a negotiated enquiry back. */
  assert.equal(enquiryStageFollowing(STAGES, "Under Negotiation", "Proposal Preparation"), null);
  assert.equal(enquiryStageFollowing(STAGES, "Awaiting Decision", "Proposal Submitted"), null);
  assert.equal(enquiryStageFollowing(STAGES, "Awaiting Decision", "Lost"), "Lost");
  for (const held of ["Won", "Lost", "On Hold"]) assert.equal(enquiryStageFollowing(STAGES, held, "Won"), null);
  /* A stage configuration no longer has is skipped. */
  assert.equal(enquiryStageFollowing(STAGES.filter((s) => s !== "Proposal Submitted"), "Proposal Preparation", "Proposal Submitted"), null);
  assert.equal(enquiryStageFollowing(STAGES, "Won", null), null);
});

test("a declined proposal is Lost with the configured reason the client's words name", () => {
  const reasons = ["Price", "Competitor", "Scope", "No response", "Deferred"];
  assert.equal(lostReasonFrom(reasons, "The price is too high for us"), "Price");
  assert.equal(lostReasonFrom(reasons, "We went with a competitor"), "Competitor");
  assert.equal(lostReasonFrom(reasons, "Not now, thanks"), null);
  assert.equal(lostReasonFrom(reasons, null), null);
  /* The database needs a reason on a Lost enquiry: "Client declined" when none is named. */
  assert.match(read("lib/server/amc/enquiries.ts"), /lostReasonFrom\(config\.enquiries\.lostReasons, facts\.rejectedReason\) \?\? CLIENT_DECLINED/);
});

test("every proposal step moves the enquiry, and a missed one catches up when enquiries are read", () => {
  assert.match(read("app/api/amc-submissions/send/route.ts"), /await followProposalStage\(admin, id,/);
  assert.match(read("app/api/amc/[token]/route.ts"), /await followProposalStage\(admin, submissionId,/);
  assert.match(read("lib/server/amc/client-decision.ts"), /await followProposalStage\(admin, input\.id, actor\)/);
  assert.match(read("lib/server/amc/contract-lifecycle.ts"), /await followProposalStage\(admin, String\(c\.submission_id\), actor\)/);
  assert.match(read("app/api/amc-submissions/versions/route.ts"), /await followProposalStage\(gate\.admin, parsed\.data\.id, gate\.actor\)/);
  /* Creating the proposal already moves it (linkEnquiryProposal). */
  assert.match(read("lib/server/amc/enquiry-proposal.ts"), /await linkEnquiryProposal\(/);

  const server = read("lib/server/amc/enquiries.ts");
  const list = server.slice(server.indexOf("export async function listEnquiries"), server.indexOf("export async function getEnquiry"));
  assert.match(list, /await followProposalStages\(/);
  assert.match(read("app/api/amc-enquiries/[enquiryId]/route.ts"), /if \(row\) await followProposalStages\(gate\.admin, config, \[row\]\)/);
  /* Never over a person's move: only from the stage read. */
  const follow = server.slice(server.indexOf("export async function followProposalStages"), server.indexOf("export async function followProposalStage("));
  assert.match(follow, /\.eq\("stage", r\.stage\)/);
  assert.match(follow, /origin: "system"/);
});

test("the reason on a Lost enquiry can be corrected, from the configured list, and is kept in its history", () => {
  const server = read("lib/server/amc/enquiries.ts");
  const fn = server.slice(server.indexOf("export async function editLostReason"), server.indexOf("export async function addFollowUp"));
  assert.match(fn, /if \(current\.stage !== ENQUIRY_STAGE\.lost\) throw new ContractError/);
  assert.match(fn, /if \(!config\.enquiries\.lostReasons\.includes\(input\.lostReason\)\) throw new ContractError/);
  assert.match(fn, /\.eq\("stage", ENQUIRY_STAGE\.lost\)/);
  assert.match(fn, /eventType: STATUS_CHANGED_EVENT/);
  const route = read("app/api/amc-enquiries/[enquiryId]/stage/route.ts");
  assert.match(route, /export async function PUT[\s\S]*requireEnquiryAccess\(ActionType\.EDIT\)[\s\S]*lostReasonEditSchema/);
  const page = read("components/dashboard/extensions/amc-contracts/enquiries/enquiry-detail.tsx");
  assert.match(page, /canEdit \? \(\s*<AlertAction>[\s\S]*setDialog\("lost-reason"\)[\s\S]*Edit reason/);
  assert.match(page, /enquiriesService\.editLostReason\(e\.id, input\)/);
});
