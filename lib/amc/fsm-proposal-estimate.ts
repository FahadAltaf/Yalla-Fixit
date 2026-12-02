/*
  The AMC proposal number from Zoho FSM's quotation sequence (2 Dec 2026,
  the user: "FSM number when shared").

  - A draft keeps its portal number (AMC-2026-0012) while it is prepared and
    approved inside.
  - When it is first shared with the client, its FSM estimate is made (the
    client is put into FSM then) and the proposal takes the estimate's
    number (18271), so the portal and FSM show the same number. The number
    the client sees never changes afterwards.
  - A later version shared is a revision in FSM, as Snagging does (Sami,
    Oct 2026): the earlier estimate is cancelled and a new one made with
    Quotation_Type__C "Revision", Root_Quotation_Number__C and
    Previous_Quotation_Number__C (FSM's "<id>_<number>" refs), and the
    proposal takes its number.
  - The estimate's status follows the proposal: sent, approved, rejected.

  Pure rules here; lib/server/amc/fsm-proposal-estimate.ts reads and writes FSM.
*/

export interface ProposalEstimateState {
  fsmEstimateId: string | null;
  fsmEstimateNumber: string | null;
  /** The proposal version the estimate was made for. */
  fsmEstimateVersion: number | null;
  fsmRootRef: string | null;
  currentVersion: number;
}

export type EstimateStep =
  | { action: "keep" }
  | { action: "create" }
  | { action: "revise"; previous: { id: string; ref: string }; rootRef: string };

/** FSM's own reference to an estimate, as its revision fields carry it. */
export function estimateRef(id: string, number: string | null): string {
  return number ? `${id}_${number}` : id;
}

/** What sharing this version needs in FSM. */
export function estimateStep(s: ProposalEstimateState): EstimateStep {
  if (!s.fsmEstimateId) return { action: "create" };
  if (s.fsmEstimateVersion === s.currentVersion) return { action: "keep" };
  const ref = estimateRef(s.fsmEstimateId, s.fsmEstimateNumber);
  return { action: "revise", previous: { id: s.fsmEstimateId, ref }, rootRef: s.fsmRootRef ?? ref };
}

/** The fields that mark a standard estimate or a revision. */
export function revisionFields(step: EstimateStep): Record<string, string> {
  if (step.action !== "revise") return { Quotation_Type__C: "Standard" };
  return {
    Root_Quotation_Number__C: step.rootRef,
    Previous_Quotation_Number__C: step.previous.ref,
    Revision_Type__C: "External",
    Quotation_Type__C: "Revision",
    Reason__C: "A new version of the AMC proposal was shared with the client from the portal",
  };
}

export type EstimateTransition = "mark_as_sent" | "approve" | "reject";

/* Past the client's approval: the contract is being made, sent or signed. */
const APPROVED = ["proposal_approved", "contract_sent", "signed", "active"];

/** The steps the estimate takes for the proposal's status, in order. */
export function estimateTransitions(status: string): EstimateTransition[] {
  if (status === "proposal_sent") return ["mark_as_sent"];
  if (APPROVED.includes(status)) return ["mark_as_sent", "approve"];
  if (status === "proposal_rejected") return ["mark_as_sent", "reject"];
  return [];
}

/** Whether the estimate's FSM status already has this step behind it. */
export function estimateReached(fsmStatus: string | null, step: EstimateTransition): boolean {
  if (!fsmStatus) return false;
  if (step === "mark_as_sent") return !/^(new|draft)$/i.test(fsmStatus);
  if (step === "approve") return /approved|convert/i.test(fsmStatus);
  return /rejected/i.test(fsmStatus);
}

/** The estimate's one line: the year's fee for the services, excl. VAT (FSM adds the tax). */
export function contractLineDescription(input: { services: readonly string[]; startDate?: string | null; endDate?: string | null; versionNo: number }): string {
  const period = input.startDate && input.endDate ? ` ${input.startDate} to ${input.endDate}` : "";
  const list = input.services.length ? `: ${input.services.join(", ")}` : "";
  return `Annual maintenance contract${period} (proposal V${input.versionNo})${list}`.slice(0, 250);
}

/** The estimate's summary, with the portal number so the office can find the proposal. */
export function estimateSummary(input: { portalNumber: string; versionNo: number; where: string | null }): string {
  return [`AMC proposal ${input.portalNumber} V${input.versionNo}`, input.where].filter(Boolean).join(" · ").slice(0, 250);
}
