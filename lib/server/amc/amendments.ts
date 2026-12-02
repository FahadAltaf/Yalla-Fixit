import type { SupabaseClient } from "@supabase/supabase-js";

import {
  AMENDMENT_LABELS,
  amendmentProblem,
  canDecide,
  proRataRefund,
  terminationEffective,
  waitsForItsDay,
  type AmendmentAction,
  type AmendmentKind,
  type AmendmentRequest,
  type AmendmentStatus,
} from "@/lib/amc/amendments";
import { servicesForProperty } from "@/components/dashboard/extensions/amc/amc-settings";
import type { AmcConfig } from "@/lib/amc/config";
import { addMonths, includedQuantityFor, termMonthsBetween, todayInDubai } from "@/lib/amc/contracts";
import { PLANNABLE_STATUSES, addDays, firstWorkingDay } from "@/lib/amc/ppm";
import { recordAmcAudit } from "@/lib/server/amc/audit";
import { getProperty } from "@/lib/server/amc/business";
import { setContractStatus } from "@/lib/server/amc/contract-state";
import { ContractError, isMissingTable, loadContract } from "@/lib/server/amc/contracts";
import { notifyUsers } from "@/lib/server/amc/notifications";
import { priceSubmission } from "@/lib/server/amc/pricing";
import { cancelVisitsFrom, touchRenewal } from "@/lib/server/amc/renewals";
import { instalmentStatus } from "@/lib/amc/payments";
import { performBoardAction } from "@/lib/server/amc/visits";
import { overlapWarning, overlappingContracts } from "@/lib/server/amc/contract-overlaps";
import { clientToFsmOnSigning } from "@/lib/server/amc/fsm-on-signing";
import { queueAmcJobBooking } from "@/lib/server/amc/fsm-work-orders";
import { prospectBecomesClient } from "@/lib/server/amc/contract-state";
import { readAmcSettings } from "@/lib/server/amc/settings";
import { configuredDeciders } from "@/lib/server/amc/site-visit-approvers";
import { recordStatusChange } from "@/lib/server/amc/status-history";

/**
 * Contract amendments on the server (Phase 13: DEV-417). Requested with a
 * reason by whoever operates the contract; approved or rejected by one AMC
 * approver (the requester may be that approver since 24 Nov 2026, and an
 * approver can do all three steps at once: requestAndApplyAmendment); then
 * applied, which is when the contract changes. Every step is in the status
 * history.
 */

type Admin = SupabaseClient;
type Row = Record<string, unknown>;
type Actor = { id: string | null; label: string | null };

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);
const NOT_MIGRATED = "Amendments are not set up on this database yet (migration 20261012140000).";
function fail(error: { code?: string; message: string }): ContractError {
  if (isMissingTable(error) || error.code === "42703" || error.code === "PGRST204") return new ContractError(NOT_MIGRATED, 503);
  /* Deciding your own amendment needs 20261124100000 (24 Nov 2026), which drops the old two-person check. */
  if (error.code === "23514" && /amc_amendments_not_self_decided/.test(error.message)) {
    return new ContractError("Deciding an amendment you asked for needs a database update (migration 20261124100000). Until it is applied, another approver decides it.", 409);
  }
  return new ContractError(error.message, error.code === "23514" || error.code === "23505" ? 409 : 400);
}

export interface AmendmentRecord {
  id: string;
  kind: AmendmentKind;
  status: AmendmentStatus;
  reason: string;
  details: Row;
  effectiveOn: string | null;
  requestedBy: string | null;
  requestedByName: string | null;
  requestedAt: string;
  decidedByName: string | null;
  decidedAt: string | null;
  decisionComment: string | null;
  appliedAt: string | null;
  resultSubmissionId: string | null;
  /** Who decides it, while it waits (24 Nov 2026). */
  deciders?: string[];
}

export async function listAmendments(admin: Admin, contractId: string): Promise<{ migrated: boolean; amendments: AmendmentRecord[] }> {
  const { data, error } = await admin
    .from("amc_contract_amendments")
    .select("id, kind, status, reason, details, effective_on, requested_by, requested_at, decided_by, decided_at, decision_comment, applied_at, result_submission_id")
    .eq("contract_id", contractId)
    .order("requested_at", { ascending: false });
  if (error) {
    if (fail(error).status === 503) return { migrated: false, amendments: [] };
    throw fail(error);
  }
  const rows = (data ?? []) as Row[];
  const people = [...new Set(rows.flatMap((r) => [str(r.requested_by), str(r.decided_by)]).filter((v): v is string => Boolean(v)))];
  const names = new Map<string, string>();
  if (people.length) {
    const { data: users } = await admin.from("user_profile").select("id, full_name, email").in("id", people);
    for (const u of (users ?? []) as Row[]) names.set(String(u.id), str(u.full_name) ?? str(u.email) ?? "—");
  }
  return {
    migrated: true,
    amendments: rows.map((r) => ({
      id: String(r.id),
      kind: r.kind as AmendmentKind,
      status: r.status as AmendmentStatus,
      reason: String(r.reason),
      details: (r.details ?? {}) as Row,
      effectiveOn: str(r.effective_on),
      requestedBy: str(r.requested_by),
      requestedByName: names.get(String(r.requested_by)) ?? null,
      requestedAt: String(r.requested_at),
      decidedByName: names.get(String(r.decided_by)) ?? null,
      decidedAt: str(r.decided_at),
      decisionComment: str(r.decision_comment),
      appliedAt: str(r.applied_at),
      resultSubmissionId: str(r.result_submission_id),
    })),
  };
}

/** What a request records beside its reason: the dates, and for a termination the refund it would mean. */
async function detailsFor(admin: Admin, contractId: string, input: AmendmentRequest): Promise<{ details: Row; effectiveOn: string | null }> {
  switch (input.kind) {
    case "scope_change":
      return { details: { mode: input.mode }, effectiveOn: input.effectiveOn };
    case "property_change": {
      const p = await getProperty(admin, input.propertyId);
      /* A live contract already on the new property (30 Nov 2026): said, as for a new contract; the approver decides. */
      const { contract } = await loadContract(admin, contractId);
      const from = input.effectiveOn > contract.startDate ? input.effectiveOn : contract.startDate;
      const overlaps = await overlappingContracts(admin, { propertyId: p.id, startDate: from, endDate: contract.endDate, excludeContractId: contractId });
      return {
        details: { propertyId: p.id, propertyLabel: [p.label, p.address].filter(Boolean).join(", "), community: p.community ?? null, overlapWarning: overlapWarning(overlaps) },
        effectiveOn: input.effectiveOn,
      };
    }
    case "hold":
      return { details: { until: input.until ?? null }, effectiveOn: input.effectiveOn };
    case "resume":
      return { details: {}, effectiveOn: input.effectiveOn };
    case "transfer":
      return { details: { to: input.to, clientId: input.clientId }, effectiveOn: input.effectiveOn };
    case "early_termination": {
      const { contract } = await loadContract(admin, contractId);
      const effectiveOn = terminationEffective(input.noticeOn, input.effectiveOn ?? null, 30, contract.endDate);
      const received = await receivedSoFar(admin, contractId);
      /* The refund if the reason is accepted as valid; the approver decides. */
      const ifValid = proRataRefund({ grandTotal: contract.grandTotal, received, startDate: contract.startDate, endDate: contract.endDate, effectiveOn, validReason: true });
      return { details: { noticeOn: input.noticeOn, received, refundIfValid: ifValid.refund, servedDays: ifValid.servedDays, totalDays: ifValid.totalDays }, effectiveOn };
    }
    case "cancellation":
      return { details: {}, effectiveOn: todayInDubai() };
  }
}

/** What a termination's refund is worked out from, for the dialogs to show how (30 Nov 2026). */
export async function refundBasis(admin: Admin, contractId: string): Promise<{ grandTotal: number; received: number; startDate: string; endDate: string } | null> {
  const { contract } = await loadContract(admin, contractId);
  if (!contract.startDate || !contract.endDate) return null;
  return { grandTotal: Number(contract.grandTotal ?? 0), received: await receivedSoFar(admin, contractId), startDate: contract.startDate, endDate: contract.endDate };
}

async function receivedSoFar(admin: Admin, contractId: string): Promise<number> {
  const { data } = await admin.from("amc_instalments").select("received_amount").eq("contract_id", contractId);
  return Math.round(((data ?? []) as Row[]).reduce((s, r) => s + Number(r.received_amount ?? 0), 0) * 100) / 100;
}

export async function requestAmendment(admin: Admin, contractId: string, input: AmendmentRequest, actor: Actor, config: AmcConfig, opts: { notifyDeciders?: boolean } = {}) {
  const { contract } = await loadContract(admin, contractId);
  const problem = amendmentProblem(input.kind, contract.status);
  if (problem) throw new ContractError(problem, 409);
  /* Ending on a set day (24 Nov 2026): nothing more is asked for on it. */
  const ending = await scheduledEnding(admin, contractId);
  if (ending) throw new ContractError(`This contract ends on ${ending.effectiveOn} (early termination), so no other change can be asked for.`, 409);
  const { data: open } = await admin.from("amc_contract_amendments").select("id").eq("contract_id", contractId).eq("kind", input.kind).in("status", ["requested", "approved"]).limit(1);
  if (open?.length) throw new ContractError(`A ${AMENDMENT_LABELS[input.kind].toLowerCase()} is already waiting on this contract.`, 409);
  const { details, effectiveOn } = await detailsFor(admin, contractId, input);
  const { data, error } = await admin
    .from("amc_contract_amendments")
    .insert({ contract_id: contractId, kind: input.kind, reason: input.reason, details, effective_on: effectiveOn, requested_by: actor.id })
    .select("id")
    .single<Row>();
  if (error) throw fail(error);
  const id = String(data.id);
  await recordStatusChange(admin, { entityType: "amendment", entityId: id, from: null, to: "requested", reason: input.reason, actor, details: { contractId, kind: input.kind } });
  const number = contract.lifecycle?.contractNumber ?? contract.proposalNumber;
  const deciders = opts.notifyDeciders === false ? { ids: [] as string[] } : await amendmentDeciders(admin, config, actor.id);
  await notifyUsers(admin, {
    event: "amendment_requested",
    userIds: deciders.ids,
    title: `${AMENDMENT_LABELS[input.kind]} to approve: AMC ${number}`,
    body: `${contract.customerName}: ${input.reason.slice(0, 200)}`,
    link: `/extensions/amc-contracts/${contractId}?tab=amendments`,
    entityType: "amendment",
    entityId: id,
    contractId,
    dedupeKey: `amendment_requested:${id}`,
  });
  return { id };
}

/**
 * Who decides an amendment (24 Nov 2026): the level 1 approvers, else level
 * 2, else level 3, else the AMC Settings approvers -- never the person who
 * asked. A termination asked for by the only level 1 approver used to be
 * sent to nobody (level 2 named no one), though Sami and Behrouz could
 * approve it.
 */
export async function amendmentDeciders(admin: Admin, config: AmcConfig, requesterId: string | null): Promise<{ ids: string[]; names: string[]; from: string }> {
  /* The one chain from AMC configuration, shared with site visits (24 Nov 2026). */
  return configuredDeciders(admin, config, requesterId);
}

/**
 * The contract's last day when an early termination (or a replacing
 * contract) has set one, else null (24 Nov 2026). Null too on a database
 * without the termination columns.
 */
export async function scheduledEnding(
  admin: Admin,
  contractId: string,
): Promise<{ effectiveOn: string; noticeOn: string | null; refund: number | null; replacedBy: string | null } | null> {
  const { data, error } = await admin.from("amc_contracts").select("termination_effective_on, termination_notice_on, termination_refund").eq("id", contractId).maybeSingle<Row>();
  if (error || !data || !str(data.termination_effective_on)) return null;
  const effectiveOn = String(data.termination_effective_on).slice(0, 10);
  /* Ending because a new contract replaces it (30 Nov 2026): said as such, not as an early termination. */
  const { data: replaced } = await admin
    .from("amc_contract_amendments")
    .select("details")
    .eq("contract_id", contractId)
    .eq("kind", "scope_change")
    .eq("status", "applied")
    .limit(20);
  const replacement = ((replaced ?? []) as Row[])
    .map((r) => (r.details ?? {}) as Row)
    .find((d) => d.replacement === "done" && str(d.endedOn) === effectiveOn);
  return {
    effectiveOn,
    noticeOn: str(data.termination_notice_on)?.slice(0, 10) ?? null,
    refund: data.termination_refund === null || data.termination_refund === undefined ? null : Number(data.termination_refund),
    replacedBy: replacement ? (str(replacement.replacedBy) ?? "a new contract") : null,
  };
}

/**
 * Instalments falling due after the contract ends are not owed (24 Nov
 * 2026): unpaid ones are waived with the reason, so nobody is reminded or
 * chased for them. One with money already against it is left for Finance.
 * The refund (proRataRefund) is worked out on what was received.
 */
async function waiveInstalmentsAfter(admin: Admin, contractId: string, lastDay: string, reason: string): Promise<number> {
  const { data, error } = await admin
    .from("amc_instalments")
    .update({ status: "waived", status_reason: reason, status_changed_at: new Date().toISOString() })
    .eq("contract_id", contractId)
    .gt("due_date", lastDay)
    .eq("received_amount", 0)
    .not("status", "in", "(received,written_off,waived)")
    .select("id");
  if (error) {
    if (!isMissingTable(error)) console.warn("[amc:amendments] instalments not waived:", error.message);
    return 0;
  }
  return (data ?? []).length;
}

/**
 * The allowances once the contract ends early (24 Nov 2026): a scheduled
 * service keeps the visits still planned before its last day; one with no
 * schedule (call outs, hours) its share of the time served. Never below
 * what is already used or booked. Before this the coverage still showed
 * the full term after a termination.
 */
async function fitAllowancesToEnd(admin: Admin, contractId: string, startDate: string, lastDay: string): Promise<number> {
  const [{ data: ents, error }, { data: lines }] = await Promise.all([
    admin.from("amc_contract_entitlements").select("id, entitlement_type, units, frequency, included_quantity, used_quantity, reserved_quantity").eq("contract_id", contractId),
    admin.from("amc_visit_lines").select("entitlement_id, status, visit:amc_visits!amc_visit_lines_visit_id_fkey(status)").eq("contract_id", contractId),
  ]);
  if (error) {
    if (!isMissingTable(error)) console.warn("[amc:amendments] allowances not fitted:", error.message);
    return 0;
  }
  const scheduled = new Map<string, number>();
  for (const l of (lines ?? []) as Row[]) {
    const id = String(l.entitlement_id);
    const visit = (Array.isArray(l.visit) ? l.visit[0] : l.visit) as Row | null;
    const kept = l.status !== "cancelled" && visit?.status !== "cancelled";
    scheduled.set(id, (scheduled.get(id) ?? 0) + (kept ? 1 : 0));
  }
  const servedMonths = Math.max(1, termMonthsBetween(startDate, lastDay) || 1);
  let changed = 0;
  for (const e of (ents ?? []) as Row[]) {
    const type = String(e.entitlement_type);
    if (type !== "visits" && type !== "hours") continue;
    const id = String(e.id);
    const floor = Number(e.used_quantity ?? 0) + Number(e.reserved_quantity ?? 0);
    const fitted = scheduled.has(id)
      ? (scheduled.get(id) ?? 0)
      : (includedQuantityFor(type as "visits" | "hours", Number(e.units ?? 1), Number(e.frequency ?? 1), servedMonths) ?? 0);
    const next = Math.max(floor, fitted);
    if (next === Number(e.included_quantity)) continue;
    const { error: upError } = await admin.from("amc_contract_entitlements").update({ included_quantity: next }).eq("id", id);
    if (!upError) changed += 1;
  }
  return changed;
}

/**
 * Undo an applied early termination (30 Nov 2026, the user: "what if I
 * change my decision"). Only before it takes effect: the contract is still
 * running and its end date stands. What applying did is put back -- the
 * visits it called off, the instalments it waived (only those, found by the
 * reason it wrote), the allowances to the full term -- and the termination
 * date is cleared. Once the contract has ended it cannot be undone here.
 * To change the date: undo it, then ask for the termination again.
 */
async function undoTermination(admin: Admin, contractId: string, row: Row, config: AmcConfig): Promise<{ visitsRestored: number; instalmentsRestored: number; allowancesFitted: number }> {
  const today = todayInDubai();
  const { contract } = await loadContract(admin, contractId);
  const { data: c, error } = await admin.from("amc_contracts").select("termination_effective_on").eq("id", contractId).maybeSingle<Row>();
  if (error) throw fail(error);
  const details = (row.details ?? {}) as Row;
  const effectiveOn = str(details.effectiveOn) ?? str(c?.termination_effective_on)?.slice(0, 10) ?? str(row.effective_on);
  if (contract.status === "terminated" || (effectiveOn && effectiveOn <= today)) {
    throw new ContractError("This termination has taken effect, so it can no longer be undone. Make a new contract for the client instead.", 409);
  }
  if (!effectiveOn) throw new ContractError("This termination has no date on the contract, so there is nothing to undo.", 409);

  const { error: clearError } = await admin
    .from("amc_contracts")
    .update({ termination_notice_on: null, termination_effective_on: null, termination_refund: null, updated_at: new Date().toISOString() })
    .eq("id", contractId);
  if (clearError) throw fail(clearError);

  /* The visits it called off, back as they were planned: booked ones scheduled (confirmed when the client had), the rest to plan. */
  let visitsRestored = 0;
  const { data: visits } = await admin
    .from("amc_visits")
    .select("id, scheduled_start, client_confirmation")
    .eq("contract_id", contractId)
    .eq("status", "cancelled")
    .eq("status_reason", `Contract ends ${effectiveOn} (early termination)`);
  for (const v of (visits ?? []) as Row[]) {
    const status = str(v.scheduled_start) ? (v.client_confirmation === "confirmed" ? "confirmed" : "scheduled") : "not_scheduled";
    const { error: vError } = await admin.from("amc_visits").update({ status, status_reason: null, updated_at: new Date().toISOString() }).eq("id", String(v.id)).eq("status", "cancelled");
    if (!vError) visitsRestored += 1;
  }
  /* Booked in FSM again (2 Dec 2026): their appointments were cancelled with the termination. */
  queueAmcJobBooking(admin, "ppm", ((visits ?? []) as Row[]).map((v) => String(v.id)), { id: null, label: null });

  /* The instalments it waived, owed again, their status from the date. */
  let instalmentsRestored = 0;
  const { data: instalments } = await admin
    .from("amc_instalments")
    .select("id, due_date, total, received_amount")
    .eq("contract_id", contractId)
    .eq("status", "waived")
    .eq("status_reason", `Not owed: the contract ends ${effectiveOn} (early termination)`);
  for (const i of (instalments ?? []) as Row[]) {
    const status = instalmentStatus(
      { total: Number(i.total ?? 0), receivedAmount: Number(i.received_amount ?? 0), dueDate: String(i.due_date), cheque: "none", manual: null },
      today,
      config.payments.dueReminderDaysBefore,
    );
    const { error: iError } = await admin
      .from("amc_instalments")
      .update({ status, status_reason: "Owed again: the early termination was undone", status_changed_at: new Date().toISOString() })
      .eq("id", String(i.id))
      .eq("status", "waived");
    if (!iError) instalmentsRestored += 1;
  }

  const allowancesFitted = await fitAllowancesToEnd(admin, contractId, contract.startDate, contract.endDate);
  return { visitsRestored, instalmentsRestored, allowancesFitted };
}

/**
 * A visit the termination called off, kept after all (30 Nov 2026, the
 * user): planned again and moved to a day before the contract ends, with
 * the board's own checks (crew, access notice). If the move is refused the
 * visit stays called off. The allowances are fitted again to what is kept.
 */
async function moveCalledOffVisit(
  admin: Admin,
  contractId: string,
  row: Row,
  input: { visitId: string; date: string; insideLeadTime?: boolean },
  actor: Actor,
  config: AmcConfig,
): Promise<{ visitId: string; date: string }> {
  const today = todayInDubai();
  const { contract } = await loadContract(admin, contractId);
  const effectiveOn = str(((row.details ?? {}) as Row).effectiveOn) ?? str(row.effective_on);
  if (!effectiveOn || contract.status === "terminated" || effectiveOn <= today) {
    throw new ContractError("This termination has taken effect, so its visits can no longer be moved.", 409);
  }
  if (input.date >= effectiveOn) throw new ContractError(`Choose a day before ${effectiveOn.split("-").reverse().join("/")}, when the contract ends.`, 400);
  if (input.date < today) throw new ContractError("Choose today or a later day.", 400);
  const reason = `Contract ends ${effectiveOn} (early termination)`;
  const { data: v, error } = await admin
    .from("amc_visits")
    .select("id, visit_no, status, status_reason, scheduled_start, client_confirmation")
    .eq("id", input.visitId)
    .eq("contract_id", contractId)
    .maybeSingle<Row>();
  if (error) throw fail(error);
  if (!v) throw new ContractError("Visit not found on this contract.", 404);
  /* Still planned (the termination's date keeps it, or it is planned after the end): the board's own move. */
  if (PLANNABLE_STATUSES.includes(String(v.status) as (typeof PLANNABLE_STATUSES)[number])) {
    await performBoardAction(
      admin,
      { action: "move", visitIds: [input.visitId], date: input.date, startTime: null, reason: "Moved before the contract's early termination", insideLeadTime: input.insideLeadTime, expiredReason: null },
      actor,
      config,
      () => true,
    );
    return { visitId: input.visitId, date: input.date };
  }
  if (v.status !== "cancelled" || v.status_reason !== reason) throw new ContractError(`Visit ${String(v.visit_no)} was not called off by this termination.`, 409);
  const status = str(v.scheduled_start) ? (v.client_confirmation === "confirmed" ? "confirmed" : "scheduled") : "not_scheduled";
  const { error: openError } = await admin.from("amc_visits").update({ status, status_reason: null, updated_at: new Date().toISOString() }).eq("id", input.visitId).eq("status", "cancelled");
  if (openError) throw fail(openError);
  try {
    await performBoardAction(
      admin,
      { action: "move", visitIds: [input.visitId], date: input.date, startTime: null, reason: "Moved before the contract's early termination", insideLeadTime: input.insideLeadTime, expiredReason: null },
      actor,
      config,
      () => true,
    );
  } catch (e) {
    await admin.from("amc_visits").update({ status: "cancelled", status_reason: reason, updated_at: new Date().toISOString() }).eq("id", input.visitId);
    throw e;
  }
  await fitAllowancesToEnd(admin, contractId, contract.startDate, effectiveOn);
  return { visitId: input.visitId, date: input.date };
}

/** A Zoho FSM step that never fails the change it follows: its outcome is recorded on the amendment. */
async function fsmStep(run: () => Promise<{ ok: boolean; state: string; message?: string }>): Promise<Row> {
  try {
    const r = await run();
    return r.ok ? { ok: true, state: r.state } : { ok: false, state: r.state, message: r.message ?? null };
  } catch (e) {
    return { ok: false, state: "failed", message: e instanceof Error ? e.message : "Zoho FSM did not answer." };
  }
}

/**
 * Carries out what is due (30 Nov 2026), on opening a contract and from
 * the daily job:
 *   - an approved hold, resume, property change or transfer whose date has
 *     come is applied;
 *   - a hold with an "until" date that has come resumes the contract
 *     (visits whose window ran out meanwhile get new dates).
 * Idempotent: an applied change is not approved any more, a resumed hold
 * carries resumedAt.
 */
export async function applyDueAmendments(
  admin: Admin,
  config: AmcConfig,
  opts: { contractId?: string } = {},
): Promise<{ applied: number; resumed: number; failed: Array<{ amendmentId: string; error: string }> }> {
  const today = todayInDubai();
  const system: Actor = { id: null, label: "AMC (on its date)" };
  const rights = { canApprove: true, canOperate: true };
  const result = { applied: 0, resumed: 0, failed: [] as Array<{ amendmentId: string; error: string }> };

  let due = admin
    .from("amc_contract_amendments")
    .select("id, contract_id, kind, effective_on")
    .eq("status", "approved")
    .in("kind", ["hold", "resume", "property_change", "transfer"])
    .lte("effective_on", today)
    .order("effective_on")
    .limit(100);
  if (opts.contractId) due = due.eq("contract_id", opts.contractId);
  const { data: rows, error } = await due;
  if (error) {
    if (!isMissingTable(error)) console.warn("[amc:amendments] due changes not read:", error.message);
    return result;
  }
  for (const r of (rows ?? []) as Row[]) {
    try {
      await performAmendmentAction(admin, String(r.contract_id), String(r.id), { action: "apply" }, system, rights, config);
      result.applied += 1;
    } catch (e) {
      result.failed.push({ amendmentId: String(r.id), error: e instanceof Error ? e.message : "Failed" });
    }
  }

  /* Holds whose "until" has come. */
  let holds = admin
    .from("amc_contract_amendments")
    .select("id, contract_id, details, applied_at, contract:amc_contracts!inner(status)")
    .eq("kind", "hold")
    .eq("status", "applied")
    .eq("contract.status", "on_hold")
    .order("applied_at", { ascending: false })
    .limit(100);
  if (opts.contractId) holds = holds.eq("contract_id", opts.contractId);
  const { data: held } = await holds;
  const seen = new Set<string>();
  for (const h of (held ?? []) as Row[]) {
    const contractId = String(h.contract_id);
    /* The latest hold of each contract is the one it is on. */
    if (seen.has(contractId)) continue;
    seen.add(contractId);
    const details = (h.details ?? {}) as Row;
    const until = str(details.until);
    if (!until || until > today || str(details.resumedAt)) continue;
    try {
      await setContractStatus(admin, contractId, "on_hold", "active", { status_reason: null }, system, `Hold ended on ${until.split("-").reverse().join("/")}`);
      const replanned = await replanAfterHold(admin, contractId, system, config);
      await admin
        .from("amc_contract_amendments")
        .update({ details: { ...details, resumedAt: new Date().toISOString(), resumedAutomatically: true, replanned } })
        .eq("id", String(h.id));
      await recordAmcAudit(admin, { entityType: "contract", entityId: contractId, eventType: "hold_ended_automatically", actorId: null, actorLabel: system.label, payload: { amendmentId: String(h.id), until, replanned } });
      result.resumed += 1;
    } catch (e) {
      result.failed.push({ amendmentId: String(h.id), error: e instanceof Error ? e.message : "Failed" });
    }
  }
  return result;
}

/**
 * A replaced contract ends once its replacement is activated (30 Nov 2026):
 * on the day the new one starts (today when that has passed). Called by
 * activation with the new contract's proposal. The visits from that day are
 * called off, later unpaid instalments waived and the allowances fitted, as
 * for an early termination, with no refund: the new contract takes over.
 */
export async function endReplacedContract(admin: Admin, submissionId: string, newStart: string, newNumber: string, actor: Actor): Promise<number> {
  const { data, error } = await admin
    .from("amc_contract_amendments")
    .select("id, contract_id, details")
    .eq("kind", "scope_change")
    .eq("status", "applied")
    .eq("result_submission_id", submissionId);
  if (error) {
    if (!isMissingTable(error)) console.warn("[amc:amendments] replaced contract not found:", error.message);
    return 0;
  }
  const today = todayInDubai();
  let ended = 0;
  for (const row of (data ?? []) as Row[]) {
    const details = (row.details ?? {}) as Row;
    if (details.mode !== "replace_contract" || details.replacement !== "pending") continue;
    const oldId = String(row.contract_id);
    const { contract } = await loadContract(admin, oldId);
    const endOn = newStart > today ? newStart : today;
    if (["active", "on_hold"].includes(contract.status)) {
      const { error: endError } = await admin
        .from("amc_contracts")
        .update({ termination_notice_on: today, termination_effective_on: endOn, termination_refund: 0, updated_at: new Date().toISOString() })
        .eq("id", oldId);
      if (endError) throw fail(endError);
      await cancelVisitsFrom(admin, oldId, endOn, `Replaced by ${newNumber || "a new contract"}`);
      await waiveInstalmentsAfter(admin, oldId, endOn, `Not owed: replaced by ${newNumber || "a new contract"}`);
      await fitAllowancesToEnd(admin, oldId, contract.startDate, endOn);
      if (endOn <= today) await setContractStatus(admin, oldId, contract.status, "terminated", { status_reason: `Replaced by ${newNumber || "a new contract"}` }, actor, "Replaced by a new contract");
      else {
        /* Its last day on the FSM contract slot now (a status change does it by itself). */
        const { queueContractSlotSync } = await import("@/lib/server/amc/fsm-contract-slot");
        queueContractSlotSync(admin, oldId, actor);
      }
      ended += 1;
    }
    await admin
      .from("amc_contract_amendments")
      .update({ details: { ...details, replacement: "done", endedOn: endOn, replacedBy: newNumber || null } })
      .eq("id", String(row.id));
    await recordAmcAudit(admin, { entityType: "contract", entityId: oldId, eventType: "contract_replaced", actorId: actor.id, actorLabel: actor.label, payload: { amendmentId: String(row.id), endOn, replacedBy: newNumber } });
  }
  return ended;
}


async function loadAmendment(admin: Admin, contractId: string, amendmentId: string): Promise<Row> {
  const { data, error } = await admin.from("amc_contract_amendments").select("*").eq("id", amendmentId).eq("contract_id", contractId).maybeSingle<Row>();
  if (error) throw fail(error);
  if (!data) throw new ContractError("Amendment not found.", 404);
  return data;
}

async function move(admin: Admin, row: Row, to: AmendmentStatus, changes: Row, actor: Actor, reason: string | null) {
  const from = String(row.status);
  const { data, error } = await admin
    .from("amc_contract_amendments")
    .update({ ...changes, status: to, updated_at: new Date().toISOString() })
    .eq("id", String(row.id))
    .eq("status", from)
    .select("id");
  if (error) throw fail(error);
  if (!data?.length) throw new ContractError("Someone else changed this amendment. Reload it.", 409);
  await recordStatusChange(admin, { entityType: "amendment", entityId: String(row.id), from, to, reason, actor, details: { contractId: String(row.contract_id), kind: String(row.kind) } });
}

export async function performAmendmentAction(
  admin: Admin,
  contractId: string,
  amendmentId: string,
  action: AmendmentAction,
  actor: Actor,
  rights: { canApprove: boolean; canOperate: boolean },
  config: AmcConfig,
) {
  const result = await runAmendmentAction(admin, contractId, amendmentId, action, actor, rights, config);
  /*
    A change of the contract's last day or client (a termination applied,
    undone or changed; a transfer; a property change) reaches its FSM
    contract slot (1 Dec 2026). A status change does it by itself.
  */
  if (action.action === "apply" || action.action === "undo" || action.action === "change_termination") {
    const { queueContractSlotSync } = await import("@/lib/server/amc/fsm-contract-slot");
    queueContractSlotSync(admin, contractId, actor);
  }
  return result;
}

async function runAmendmentAction(
  admin: Admin,
  contractId: string,
  amendmentId: string,
  action: AmendmentAction,
  actor: Actor,
  rights: { canApprove: boolean; canOperate: boolean },
  config: AmcConfig,
) {
  const row = await loadAmendment(admin, contractId, amendmentId);
  const kind = row.kind as AmendmentKind;
  const now = new Date().toISOString();
  switch (action.action) {
    case "approve":
    case "reject": {
      if (row.status !== "requested") throw new ContractError("Only a request waiting for approval can be decided.", 409);
      if (!rights.canApprove) throw new ContractError("Only an AMC approver decides amendments.", 403);
      if (!canDecide(str(row.requested_by), actor.id ?? "")) throw new ContractError("You asked for this amendment, so someone else must decide it.", 403);
      const details = { ...((row.details ?? {}) as Row) };
      if (action.action === "approve" && kind === "early_termination") details.validReason = Boolean(action.validReason);
      await move(admin, row, action.action === "approve" ? "approved" : "rejected", { decided_by: actor.id, decided_at: now, decision_comment: action.comment ?? null, details }, actor, action.comment ?? null);
      /* Told only when someone else decided it. */
      if (row.requested_by && row.requested_by !== actor.id) {
        await notifyUsers(admin, {
          event: action.action === "approve" ? "amendment_approved" : "amendment_rejected",
          userIds: [String(row.requested_by)],
          title: `${AMENDMENT_LABELS[kind]} ${action.action === "approve" ? "approved" : "rejected"}`,
          body: action.comment ?? (action.action === "approve" ? "It can be applied now." : ""),
          link: `/extensions/amc-contracts/${contractId}?tab=amendments`,
          entityType: "amendment",
          entityId: amendmentId,
          contractId,
          dedupeKey: `amendment_decided:${amendmentId}`,
        });
      }
      return { ok: true as const };
    }
    case "withdraw": {
      if (!["requested", "approved"].includes(String(row.status))) throw new ContractError("Only an open request can be withdrawn.", 409);
      if (row.requested_by !== actor.id && !rights.canApprove) throw new ContractError("Only the requester or an approver withdraws it.", 403);
      await move(admin, row, "withdrawn", {}, actor, null);
      return { ok: true as const };
    }
    case "undo": {
      if (kind !== "early_termination") throw new ContractError("Only an early termination can be undone. Ask for another amendment instead.", 400);
      if (row.status !== "applied") throw new ContractError("Only an applied early termination can be undone; withdraw an open request instead.", 409);
      if (!rights.canApprove) throw new ContractError("Only an AMC approver can undo an early termination.", 403);
      const restored = await undoTermination(admin, contractId, row, config);
      await move(admin, row, "withdrawn", { details: { ...((row.details ?? {}) as Row), undone: { by: actor.id, byName: actor.label, at: now, reason: action.comment, ...restored } } }, actor, action.comment);
      await recordAmcAudit(admin, { entityType: "contract", entityId: contractId, eventType: "amendment_undone_early_termination", actorId: actor.id, actorLabel: actor.label, justification: action.comment, payload: { amendmentId, ...restored } });
      return { ok: true as const, ...restored };
    }
    case "move_visit": {
      if (kind !== "early_termination" || row.status !== "applied") throw new ContractError("Only a visit called off by an applied early termination is moved here.", 409);
      if (!rights.canApprove && !rights.canOperate) throw new ContractError("You cannot change this contract's visits.", 403);
      const moved = await moveCalledOffVisit(admin, contractId, row, action, actor, config);
      return { ok: true as const, ...moved };
    }
    case "change_termination": {
      if (kind !== "early_termination") throw new ContractError("Only an early termination can be changed this way.", 400);
      if (row.status !== "applied") throw new ContractError("Only an applied early termination can be changed; withdraw an open request and ask again.", 409);
      if (!rights.canApprove) throw new ContractError("Only an AMC approver can change an early termination.", 403);
      const { contract } = await loadContract(admin, contractId);
      const details = (row.details ?? {}) as Row;
      const before = { noticeOn: str(details.noticeOn), effectiveOn: str(details.effectiveOn) ?? str(row.effective_on), validReason: details.validReason === true, reason: String(row.reason) };
      /* Put back as before the termination (refused once it has taken effect), then end it again with the new values. */
      await undoTermination(admin, contractId, row, config);
      const effectiveOn = terminationEffective(action.noticeOn, action.effectiveOn ?? null, 30, contract.endDate);
      const nextDetails: Row = { ...details, noticeOn: action.noticeOn, validReason: action.validReason };
      delete nextDetails.undone;
      const nextRow: Row = { ...row, reason: action.reason, effective_on: effectiveOn, details: nextDetails };
      let result: { details: Row };
      try {
        result = await applyAmendment(admin, contractId, nextRow, actor, config);
      } catch (e) {
        /* The new values could not be applied: end it again as it was, so the contract is never left without its termination. */
        await applyAmendment(admin, contractId, row, actor, config).catch((again) => console.error("[amc:amendments] termination not restored:", again));
        throw e;
      }
      const after = { noticeOn: action.noticeOn, effectiveOn: String(result.details.effectiveOn ?? effectiveOn), validReason: action.validReason, reason: action.reason };
      const changes = [...(Array.isArray(details.changes) ? (details.changes as unknown[]) : []), { at: now, by: actor.id, byName: actor.label, why: action.comment, from: before, to: after }];
      const { error: saveError } = await admin
        .from("amc_contract_amendments")
        .update({ reason: action.reason, effective_on: after.effectiveOn, details: { ...nextDetails, ...result.details, changes } })
        .eq("id", amendmentId);
      if (saveError) throw fail(saveError);
      await recordAmcAudit(admin, { entityType: "contract", entityId: contractId, eventType: "amendment_changed_early_termination", actorId: actor.id, actorLabel: actor.label, justification: action.comment, payload: { amendmentId, from: before, to: after } });
      return { ok: true as const, effectiveOn: after.effectiveOn };
    }
    case "apply": {
      if (row.status !== "approved") throw new ContractError("Only an approved amendment can be applied.", 409);
      if (waitsForItsDay(kind, str(row.effective_on), todayInDubai())) {
        throw new ContractError(`It takes effect on ${String(row.effective_on).slice(0, 10).split("-").reverse().join("/")} and is applied automatically that day.`, 409);
      }
      if (!rights.canOperate && !rights.canApprove) throw new ContractError("You cannot change this contract.", 403);
      const result = await applyAmendment(admin, contractId, row, actor, config);
      await move(admin, row, "applied", { applied_by: actor.id, applied_at: now, ...(result.submissionId ? { result_submission_id: result.submissionId } : {}), details: { ...((row.details ?? {}) as Row), ...result.details } }, actor, null);
      await recordAmcAudit(admin, { entityType: "contract", entityId: contractId, eventType: `amendment_applied_${kind}`, actorId: actor.id, actorLabel: actor.label, justification: String(row.reason), payload: { amendmentId, ...result.details } });
      return { ok: true as const, ...result };
    }
  }
}

/**
 * DEV-417 (26 Nov 2026, the user: "only one approver can do it"): an AMC
 * approver ends or changes a contract in one step -- asked for, approved and
 * applied at once, each step in the status history under their name, as
 * self-approval was allowed on 24 Nov (lib/amc/workflow.ts). Anyone else
 * still asks, and one approver decides.
 */
export async function requestAndApplyAmendment(
  admin: Admin,
  contractId: string,
  input: AmendmentRequest,
  actor: Actor,
  config: AmcConfig,
  decision: { validReason?: boolean },
) {
  const { id } = await requestAmendment(admin, contractId, input, actor, config, { notifyDeciders: false });
  const rights = { canApprove: true, canOperate: true };
  await performAmendmentAction(
    admin,
    contractId,
    id,
    {
      action: "approve",
      comment: "Approved in one step by the approver who asked for it",
      ...(input.kind === "early_termination" ? { validReason: Boolean(decision.validReason) } : {}),
    },
    actor,
    rights,
    config,
  );
  /* A dated change for a later day is approved now and applied on that day (30 Nov 2026). */
  const effectiveOn = "effectiveOn" in input ? (input.effectiveOn ?? null) : null;
  if (waitsForItsDay(input.kind, effectiveOn, todayInDubai())) return { id, applied: false as const, scheduledFor: effectiveOn };
  const applied = await performAmendmentAction(admin, contractId, id, { action: "apply" }, actor, rights, config);
  return { id, applied: true as const, ...("submissionId" in applied && applied.submissionId ? { submissionId: applied.submissionId } : {}) };
}

/* ------------------------------------------------------------------ */
/* Applying                                                            */
/* ------------------------------------------------------------------ */

async function applyAmendment(admin: Admin, contractId: string, row: Row, actor: Actor, config: AmcConfig): Promise<{ details: Row; submissionId?: string }> {
  const kind = row.kind as AmendmentKind;
  const details = (row.details ?? {}) as Row;
  const reason = String(row.reason);
  const today = todayInDubai();
  const { contract } = await loadContract(admin, contractId);
  const problem = amendmentProblem(kind, contract.status);
  if (problem) throw new ContractError(problem, 409);

  switch (kind) {
    case "hold":
      await setContractStatus(admin, contractId, contract.status, "on_hold", { status_reason: reason }, actor, reason);
      return { details: { heldFrom: str(row.effective_on) ?? today, until: str(details.until) } };

    case "resume": {
      await setContractStatus(admin, contractId, contract.status, "active", { status_reason: null }, actor, reason);
      const replanned = await replanAfterHold(admin, contractId, actor, config);
      return { details: { replanned } };
    }

    case "property_change": {
      const p = await getProperty(admin, String(details.propertyId));
      const property = { ...(contract.property as Row), propertyAddress: p.address ?? p.label, propertyDetail: p.label, community: p.community ?? null };
      const { error } = await admin
        .from("amc_contracts")
        .update({ property_id: p.id, property_label: [p.label, p.address].filter(Boolean).join(", "), property, updated_at: new Date().toISOString() })
        .eq("id", contractId);
      if (error) throw fail(error);
      /* The new address in Zoho FSM, on the contract's FSM client (30 Nov 2026). Never fails the change. */
      const fsm = await fsmStep(() => clientToFsmOnSigning(admin, contractId, actor));
      return { details: { from: contract.propertyLabel, to: details.propertyLabel, fsm } };
    }

    case "transfer": {
      const to = (details.to ?? {}) as Row;
      const customer = { ...(contract.customer as Row), customerName: to.customerName, customerEmail: to.customerEmail ?? null, customerPhone: to.customerPhone ?? null, role: to.role };
      const clientId = str(details.clientId);
      /*
        The contract's FSM customer is the new client (30 Nov 2026): the old
        link is dropped and the new client is put into Zoho FSM -- linked by
        email when FSM has them, otherwise created -- with the property.
      */
      const { error } = await admin
        .from("amc_contracts")
        .update({
          customer,
          customer_name: String(to.customerName),
          ...(clientId ? { customer_id: clientId } : {}),
          fsm_contact_id: null,
          fsm_contact_name: null,
          fsm_customer_id: null,
          fsm_customer_linked_at: null,
          fsm_customer_linked_by: null,
          updated_at: new Date().toISOString(),
        })
        .eq("id", contractId);
      if (error) throw fail(error);
      if (clientId) await prospectBecomesClient(admin, clientId, actor, `Took over contract ${contract.lifecycle?.contractNumber ?? contract.proposalNumber}`).catch(() => undefined);
      const fsm = clientId ? await fsmStep(() => clientToFsmOnSigning(admin, contractId, actor)) : { ok: false, state: "no_client", message: "No client on file was chosen." };
      return { details: { from: contract.customerName, to: to.customerName, fsm } };
    }

    case "early_termination": {
      /* An older request may carry a date past the end (29 Nov 2026): the contract ends on its end date. */
      const effectiveOn = String(row.effective_on) > contract.endDate ? contract.endDate : String(row.effective_on);
      const received = await receivedSoFar(admin, contractId);
      const refund = proRataRefund({ grandTotal: contract.grandTotal, received, startDate: contract.startDate, endDate: contract.endDate, effectiveOn, validReason: Boolean(details.validReason) });
      const { error } = await admin
        .from("amc_contracts")
        .update({ termination_notice_on: details.noticeOn, termination_effective_on: effectiveOn, termination_refund: refund.refund, updated_at: new Date().toISOString() })
        .eq("id", contractId);
      if (error) throw fail(error);
      /* On or after its date it takes effect now; otherwise on its day (opening the contract, or the daily job). */
      if (effectiveOn <= today) {
        await setContractStatus(admin, contractId, contract.status, "terminated", { status_reason: reason }, actor, reason);
        await cancelVisitsFrom(admin, contractId, effectiveOn, "Contract terminated");
      } else {
        /* The visits after its last day will not happen: off the schedule now (24 Nov 2026), not on the day. */
        await cancelVisitsFrom(admin, contractId, effectiveOn, `Contract ends ${effectiveOn} (early termination)`);
      }
      const instalmentsWaived = await waiveInstalmentsAfter(admin, contractId, effectiveOn, `Not owed: the contract ends ${effectiveOn} (early termination)`);
      const allowancesFitted = await fitAllowancesToEnd(admin, contractId, contract.startDate, effectiveOn);
      return { details: { effectiveOn, refund: refund.refund, received, servedDays: refund.servedDays, totalDays: refund.totalDays, instalmentsWaived, allowancesFitted } };
    }

    case "cancellation": {
      const nowIso = new Date().toISOString();
      await setContractStatus(admin, contractId, contract.status, "cancelled", { cancelled_at: nowIso, cancelled_by: actor.id, cancellation_reason: reason, status_reason: reason }, actor, reason);
      await cancelVisitsFrom(admin, contractId, "0001-01-01", "Contract cancelled");
      await waiveInstalmentsAfter(admin, contractId, "0001-01-01", "Not owed: the contract was cancelled");
      return { details: {} };
    }

    case "scope_change": {
      const effectiveOn = String(row.effective_on);
      const submissionId = await draftForScopeChange(admin, contractId, String(details.mode) as "add_services" | "replace_contract", effectiveOn, actor);
      /*
        A full new contract replaces this one (30 Nov 2026, the user): this
        one runs on until the new contract is activated, and then ends on the
        day the new one starts (endReplacedContract). A proposal that is
        never signed ends nothing.
      */
      await touchRenewal(admin, contractId);
      return { details: { proposalCreated: true, ...(details.mode === "replace_contract" ? { replacement: "pending", replaceFrom: effectiveOn < today ? today : effectiveOn } : {}) }, submissionId };
    }
  }
}

/** Visits whose window passed during the hold get a fresh window from tomorrow. */
async function replanAfterHold(admin: Admin, contractId: string, actor: Actor, config: AmcConfig): Promise<number> {
  const today = todayInDubai();
  const { data } = await admin
    .from("amc_visits")
    .select("id, visit_no, target_date, window_end")
    .eq("contract_id", contractId)
    .lt("window_end", today)
    .in("status", ["not_scheduled", "scheduled", "rescheduled", "confirmed", "pending_access"]);
  const start = addDays(today, 1);
  const end = addDays(start, config.scheduling.serviceWindowDays - 1);
  const target = firstWorkingDay(start, end, { weekendDays: config.calendar.weekendDays, holidays: config.calendar.holidays });
  let n = 0;
  for (const v of (data ?? []) as Row[]) {
    const { error } = await admin
      .from("amc_visits")
      .update({ window_start: start, window_end: end, target_date: target, status: "not_scheduled", scheduled_start: null, scheduled_end: null, updated_at: new Date().toISOString() })
      .eq("id", String(v.id));
    if (error) continue;
    /* Off the schedule: its FSM appointment is cancelled (2 Dec 2026). */
    queueAmcJobBooking(admin, "ppm", [String(v.id)], { id: null, label: null });
    await admin.from("amc_visit_changes").insert({
      contract_id: contractId,
      visit_id: String(v.id),
      change_type: "rescheduled",
      from_date: String(v.target_date),
      to_date: target,
      reason: "Planned again after the hold",
      actor_id: actor.id,
      actor_label: actor.label,
    });
    n += 1;
  }
  /* New dates, so the numbers follow them again (1 Dec 2026). */
  if (n) {
    const { renumberVisits } = await import("@/lib/server/amc/ppm");
    await renumberVisits(admin, contractId).catch(() => undefined);
  }
  return n;
}

/**
 * The proposal a scope change opens (BRD 5.16): for extra services, a new
 * draft with the same client and property and nothing ticked; to replace
 * the contract, a full draft with today's services ticked, from the
 * effective date for a new term. Both go through the normal flow.
 */
async function draftForScopeChange(admin: Admin, contractId: string, mode: "add_services" | "replace_contract", effectiveOn: string, actor: Actor): Promise<string> {
  const { contract, entitlements } = await loadContract(admin, contractId);
  const settings = await readAmcSettings(admin);
  const unitType = String(contract.property.unitType ?? contract.unitType ?? "");
  const offered = servicesForProperty(settings, [typeof contract.property.propertyType === "string" ? contract.property.propertyType : null, unitType]);
  const ticked =
    mode === "replace_contract"
      ? entitlements
          .filter((e) => offered.some((s) => s.id === e.serviceId))
          /* A line included at no charge (the hotline, the call-out allowances) stays free (30 Nov 2026): it had no base price to copy, and the draft could not be submitted. */
          .map((e) => {
            const free = e.basePrice === null && Number(e.contractedPrice ?? 0) === 0;
            return { serviceId: e.serviceId, included: true, units: e.units, frequency: e.frequency, basePrice: free ? null : e.basePrice, free };
          })
      : [];
  const priced = priceSubmission({ services: ticked, discountPercent: mode === "replace_contract" ? contract.discountPercent : 0, unitType, settings });
  if (!priced.ok) throw new ContractError(priced.error, 409);
  const have = new Set(priced.services.map((s) => s.serviceId));
  const rows = [
    ...priced.services,
    ...offered
      .filter((s) => !have.has(s.id))
      .map((s) => ({ serviceId: s.id, included: false, units: 1, frequency: s.frequencyPerYear && s.frequencyPerYear >= 1 ? Math.trunc(s.frequencyPerYear) : 1, basePrice: null, price: 0 })),
  ];
  /* A term ends the day before its anniversary (01/12/2026 runs to 30/11/2027), as activation sets it. */
  const anniversary = mode === "replace_contract" ? addMonths(effectiveOn, 12) : null;
  const endDate = anniversary ? addDays(anniversary, -1) : contract.endDate;
  const managers = [...contract.accountManagers].slice(0, 2).map((m) => ({ name: String(m?.name ?? ""), phone: String(m?.phone ?? "") }));
  while (managers.length < 2) managers.push({ name: "", phone: "" });
  const { data, error } = await admin
    .from("amc_submissions")
    .insert({
      owner_id: actor.id,
      status: "draft",
      property: { ...contract.property },
      customer: { ...contract.customer, startDate: effectiveOn, endDate, proposalNumber: "" },
      document_options: {
        optionalSections: { supplyInstallPriceList: false, additionalFixedPriceServices: false },
        priceListRows: [],
        accountManagers: managers,
        amendmentOf: { contractId, mode },
      },
      services: rows,
      discount_percent: priced.discount_percent,
      discount_amount: priced.discount_amount,
      final_price: priced.final_price,
      generated_documents: [],
      updated_at: new Date().toISOString(),
    })
    .select("id, proposal_number, customer")
    .single<{ id: string; proposal_number: string; customer: Row }>();
  if (error) throw new ContractError(error.message, 400);
  await admin.from("amc_submissions").update({ customer: { ...(data.customer ?? {}), proposalNumber: data.proposal_number } }).eq("id", data.id);
  return data.id;
}
