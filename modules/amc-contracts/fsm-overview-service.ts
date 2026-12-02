import { amcFetchJson, amcRequest } from "@/lib/amc/http-cache";
import type { AmcJobKind } from "@/lib/amc/fsm-work-order";
import type { FsmActivityRow, FsmContractRow, FsmEstimateRow, FsmJobRow, FsmOverview, FsmSetting, FsmSetupStep, FsmSwitch } from "@/lib/server/amc/fsm-overview";

/**
 * Browser calls for AMC -> FSM mapping (2 Dec 2026). Every send answers
 * { ok, message }: FSM refusing is an answer to show, not an exception.
 */

export type { FsmActivityRow, FsmContractRow, FsmEstimateRow, FsmJobRow, FsmSetting, FsmSetupStep, FsmSwitch };

export interface FsmOverviewResponse extends FsmOverview {
  canResendAll: boolean;
  canSyncEstimates: boolean;
}

export interface FsmSendAnswer {
  ok: boolean;
  message: string;
}

async function send(url: string, body?: unknown, fallback = "Zoho FSM did not take it."): Promise<FsmSendAnswer & Record<string, unknown>> {
  const res = await amcFetchJson(url, { method: "POST", ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const value = (res.body ?? {}) as Record<string, unknown>;
  const message = typeof value.message === "string" ? value.message : typeof value.error === "string" ? value.error : typeof value.fsmProblem === "string" ? value.fsmProblem : "";
  const ok = res.ok && value.ok !== false && !value.fsmProblem;
  return { ...value, ok, message: message || (ok ? "" : fallback) };
}

export const fsmOverviewService = {
  overview() {
    return amcRequest<FsmOverviewResponse>("/api/amc-fsm");
  },
  testConnection() {
    return send("/api/amc-fsm", { action: "test_connection" });
  },
  syncContract(contractId: string) {
    return send("/api/amc-fsm", { action: "sync_contract", contractId });
  },
  syncEstimate(submissionId: string) {
    return send("/api/amc-fsm", { action: "sync_estimate", submissionId });
  },
  async resendJobs() {
    const res = await amcFetchJson("/api/amc-fsm", { method: "POST", body: JSON.stringify({ action: "resend_jobs" }) });
    const value = (res.body ?? {}) as { sent?: number; failed?: number; left?: number; problems?: string[]; error?: string };
    if (!res.ok) throw new Error(value.error ?? "Could not send the jobs again.");
    return { sent: value.sent ?? 0, failed: value.failed ?? 0, left: value.left ?? 0, problems: value.problems ?? [] };
  },
  /** A job's work order and appointment, booked or completed as the job stands (the job page's Send to FSM again). */
  sendJob(kind: AmcJobKind, id: string) {
    return send(`/api/amc-fsm-jobs/${kind}/${encodeURIComponent(id)}`);
  },
  /** The contract's client put into FSM (when signing could not). */
  putClient(contractId: string) {
    return send(`/api/amc-contracts/${encodeURIComponent(contractId)}/fsm/client`);
  },
  /** A quotation not in FSM yet, created there now. */
  retryQuotation(kind: "call_out" | "additional_work", entityId: string) {
    return send(`/api/amc-field-work/${kind}/${encodeURIComponent(entityId)}/quotation`, { action: "retry_fsm" });
  },
};
