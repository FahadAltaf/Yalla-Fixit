import { createHash, randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

import { fillTemplate, whatsappUrl } from "@/lib/amc/approval-ladder";
import {
  CALL_OUT_PRIORITY_LABELS,
  OPEN_CALL_OUT_STATUSES,
  SETTLED_ADDITIONAL_WORK,
  allowanceBalance,
  canMoveCallOut,
  checkCallOutCoverage,
  loggedInTime,
  nearZero,
  needsAdditionalWork,
  slaDeadlines,
  slaDueAt,
  slaState,
  scheduledInTime,
  type AllowanceBalance,
  type CallOutAction,
  type CallOutCreateInput,
  type CallOutPriority,
  type CallOutStatus,
  type CoverageAnswer,
  type SlaState,
} from "@/lib/amc/call-outs";
import { approversForLevel, type AmcConfig } from "@/lib/amc/config";
import { isInForce, todayInDubai } from "@/lib/amc/contracts";
import { templateText } from "@/lib/amc/message-templates";
import { AMC_PHOTO_MAX_BYTES, PHOTO_EXTENSION, detectImageType } from "@/lib/amc/photos";
import { assignmentProblems, suggestCrew, type Trade } from "@/lib/amc/visits";
import { recordAmcAudit } from "@/lib/server/amc/audit";
import { assertFsmQuotation, fsmQuotationFlags, fsmQuotationState, recordFsmQuotationSkip, setFsmQuotation, type FsmQuotationFlag } from "@/lib/server/amc/fsm-quotation";
import { ContractError, isMissingTable } from "@/lib/server/amc/contracts";
import { notifyEntitlementState, notifyUsers } from "@/lib/server/amc/notifications";
import { recordSend } from "@/lib/server/amc/proposal-share";
import { noCategoryColumn } from "@/lib/server/amc/assessment-photos";
import { AMC_DOCUMENTS_BUCKET } from "@/lib/server/amc/signed-archive";
import { recordStatusChange } from "@/lib/server/amc/status-history";
import { closeAmcTodos, openAmcTodo } from "@/lib/server/amc/todos";
import { initialOutcome, type SendChannel } from "@/lib/amc/send-channels";
import { clientEmailHtml, escapeEmailHtml } from "@/lib/email-brand";
import { sendEmail } from "@/lib/server/send-email";
import { crewFitsForSlot, dubaiSlot } from "@/lib/server/amc/visits";
import { checkFieldLeadTime } from "@/lib/server/amc/lead-time";
import { alertCrewChange } from "@/lib/server/amc/crew-alerts";
import { approveExpiredBooking } from "@/lib/server/amc/expired-booking";
import { contractExpiredOn } from "@/lib/amc/expired-booking";
import { effectiveExclusions } from "@/lib/amc/scope-defaults";
import { handymanEntitlement, splitHandymanHours, teamsFromCrew } from "@/lib/amc/handyman-hours";

/**
 * Call outs on the server (Phase 11: DEV-405, 406, 408, 409, to-do 8).
 * Logged from a call, WhatsApp or email against a contract; the coverage
 * answer is given before it is confirmed; a covered booking reserves a
 * unit of the allowance, consumed when the call out closes and released
 * when it is cancelled. The FSM appointment comes in Phase 15; until then
 * attendance and resolution are recorded in the portal.
 */

type Admin = SupabaseClient;
type Row = Record<string, unknown>;
type Actor = { id: string | null; label: string | null };

const NOT_MIGRATED = "Call outs are not set up on this database yet (migration 20261012120000).";
export const notMigrated = (error: { code?: string } | null | undefined) =>
  isMissingTable(error) || error?.code === "42703" || error?.code === "PGRST204";
export function fail(error: { code?: string; message: string }): ContractError {
  if (notMigrated(error)) return new ContractError(NOT_MIGRATED, 503);
  return new ContractError(error.message, error.code === "23514" || error.code === "23505" ? 409 : 400);
}
export const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);
export const one = (v: unknown): Row | null => (Array.isArray(v) ? ((v[0] as Row | undefined) ?? null) : ((v as Row | null) ?? null));
const strings = (v: unknown): string[] => (Array.isArray(v) ? (v as unknown[]).map(String) : []);
const dateOf = (iso: string) => todayInDubai(new Date(iso));

/** Who hears about call outs besides the contract owner: the supervisors (named, else level 1 approvers). */
export function callOutSupervisors(config: AmcConfig): string[] {
  return config.scheduling.supervisorUserIds.length ? config.scheduling.supervisorUserIds : approversForLevel(config, 1);
}

/* ------------------------------------------------------------------ */
/* The contract and its call-out allowance                             */
/* ------------------------------------------------------------------ */

const CONTRACT_FACTS =
  "id, status, start_date, end_date, contract_number, proposal_number, customer_name, property_label, customer, property, " +
  "submission:amc_submissions!amc_contracts_submission_id_fkey(id, owner_id)";
const ENTITLEMENT_FACTS =
  "id, service_id, service_label, entitlement_type, call_out_class, included_quantity, used_quantity, reserved_quantity, labour_covered, material_coverage, value_limit_aed, exclusions";

export interface CallOutContract {
  id: string;
  status: string;
  startDate: string;
  endDate: string;
  number: string;
  customerName: string;
  propertyLabel: string;
  customer: Row;
  property: Row;
  ownerId: string | null;
  submissionId: string | null;
  entitlements: Array<{
    id: string;
    serviceId: string;
    serviceLabel: string;
    entitlementType: "visits" | "hours" | "unlimited" | "informational";
    callOutClass: CallOutPriority | null;
    includedQuantity: number | null;
    usedQuantity: number;
    reservedQuantity: number;
    labourCovered: boolean;
    materialCoverage: "none" | "consumables" | "parts_within_limit" | "all";
    valueLimitAed: number | null;
    exclusions: string | null;
  }>;
}

export async function loadCallOutContract(admin: Admin, contractId: string): Promise<CallOutContract> {
  /* The contract and its entitlements need only its id: read together. */
  const [{ data: c, error }, { data: ents, error: entError }] = await Promise.all([
    admin.from("amc_contracts").select(CONTRACT_FACTS).eq("id", contractId).maybeSingle<Row>(),
    admin.from("amc_contract_entitlements").select(ENTITLEMENT_FACTS).eq("contract_id", contractId).order("sort_order"),
  ]);
  if (error) throw fail(error);
  if (!c) throw new ContractError("Contract not found.", 404);
  if (entError) throw fail(entError);
  const submission = one(c.submission);
  return {
    id: String(c.id),
    status: String(c.status),
    startDate: String(c.start_date),
    endDate: String(c.end_date),
    number: String(c.contract_number ?? c.proposal_number ?? ""),
    customerName: String(c.customer_name ?? ""),
    propertyLabel: String(c.property_label ?? ""),
    customer: (c.customer ?? {}) as Row,
    property: (c.property ?? {}) as Row,
    ownerId: str(submission?.owner_id),
    submissionId: str(submission?.id),
    entitlements: ((ents ?? []) as Row[]).map((e) => ({
      id: String(e.id),
      serviceId: String(e.service_id),
      serviceLabel: String(e.service_label),
      entitlementType: e.entitlement_type as CallOutContract["entitlements"][number]["entitlementType"],
      callOutClass: (str(e.call_out_class) as CallOutPriority | null) ?? null,
      includedQuantity: e.included_quantity === null ? null : Number(e.included_quantity),
      usedQuantity: Number(e.used_quantity ?? 0),
      reservedQuantity: Number(e.reserved_quantity ?? 0),
      labourCovered: e.labour_covered !== false,
      materialCoverage: (str(e.material_coverage) ?? "consumables") as CallOutContract["entitlements"][number]["materialCoverage"],
      valueLimitAed: e.value_limit_aed === null || e.value_limit_aed === undefined ? null : Number(e.value_limit_aed),
      /* The contract's own exclusions, else the library's standard ones for the service. */
      exclusions: effectiveExclusions(String(e.service_id), str(e.exclusions)).text,
    })),
  };
}

/** The contract's service for call outs of this priority (by its class, else by the catalogue id). */
export function callOutEntitlement(contract: CallOutContract, priority: CallOutPriority) {
  return (
    contract.entitlements.find((e) => e.callOutClass === priority) ??
    contract.entitlements.find((e) => e.serviceId === (priority === "emergency" ? "emergency" : "non-emergency")) ??
    null
  );
}

export interface CoveragePreview extends CoverageAnswer {
  /** DEV-495: the contract's free handyman hours, whatever is being booked (null: none). */
  handymanBalance: AllowanceBalance | null;
  handymanLabel: string | null;
  entitlementId: string | null;
  serviceLabel: string | null;
  exclusions: string | null;
  nearZero: boolean;
  sla: { attendDueAt: string | null; scheduleDueAt: string | null };
}

export function previewCoverage(
  contract: CallOutContract,
  input: Pick<CallOutCreateInput, "priority" | "partsExpected" | "partsValueAed" | "excluded" | "handymanTeams"> & { reportedAt?: string },
  config: AmcConfig,
): CoveragePreview {
  /* DEV-495: a handyman job draws on the free hours, not a call out of its priority. */
  const hours = handymanEntitlement(contract.entitlements);
  const handyman = Boolean(input.handymanTeams);
  const e = handyman ? hours : callOutEntitlement(contract, input.priority);
  const reportedAt = input.reportedAt ?? new Date().toISOString();
  const checked = checkCallOutCoverage({
    contractInForce: isInForce({ status: contract.status as "active", startDate: contract.startDate, endDate: contract.endDate }, dateOf(reportedAt)),
    entitlement: e,
    /* At least an hour left to book on the free hours; the hours actually used come off at closing. */
    quantity: 1,
    partsExpected: input.partsExpected,
    partsValueAed: input.partsValueAed ?? null,
    excluded: input.excluded,
  });
  const answer: CoverageAnswer = handyman
    ? {
        ...checked,
        /* Nothing is held at booking: the hours used are recorded when the job closes. */
        reserves: false,
        reasons: !e
          ? ["Chargeable.", "This contract has no free handyman hours."]
          : checked.coverage === "covered" && checked.balance && !checked.balance.unlimited
            ? [`Covered: ${e.serviceLabel}, ${checked.balance.remaining} of ${checked.balance.included} hours left before this job.`, ...checked.reasons.slice(1)]
            : checked.reasons,
      }
    : checked;
  return {
    ...answer,
    handymanBalance: hours ? allowanceBalance(hours) : null,
    handymanLabel: hours?.serviceLabel ?? null,
    entitlementId: e?.id ?? null,
    serviceLabel: e?.serviceLabel ?? null,
    exclusions: e?.exclusions ?? null,
    nearZero: answer.balance ? nearZero(answer.balance, config.allowances.warningRemaining) : false,
    sla: slaDeadlines(input.priority, reportedAt, config.sla),
  };
}

/* ------------------------------------------------------------------ */
/* Logging a call out                                                  */
/* ------------------------------------------------------------------ */

export async function createCallOut(admin: Admin, input: CallOutCreateInput, actor: Actor, config: AmcConfig, canOverride: boolean, canApproveExpired = false) {
  const contract = await loadCallOutContract(admin, input.contractId);
  /* DEV-496: on an expired contract only with an AMC approver's reason, logged on the contract. */
  const facts = { id: contract.id, status: contract.status, endDate: contract.endDate, number: contract.number };
  const expired = contractExpiredOn(facts, dateOf(input.reportedAt));
  if (!expired && !["active", "on_hold"].includes(contract.status)) throw new ContractError("Call outs are logged against an active contract.", 409);
  if (Date.parse(input.reportedAt) > Date.now() + 5 * 60_000) throw new ContractError("The call cannot be in the future.", 400);
  if (expired) await approveExpiredBooking(admin, { contract: facts, day: dateOf(input.reportedAt), what: "Call out logged", reason: input.expiredReason, canApprove: canApproveExpired }, actor);
  const preview = previewCoverage(contract, input, config);
  let coverage = preview.coverage;
  let overrideReason: string | null = null;
  if (preview.coverage === "chargeable" && input.overrideReason) {
    if (!canOverride) throw new ContractError("Only someone with AMC Allowances (Approve) may book a chargeable call out as covered.", 403);
    coverage = "covered";
    overrideReason = input.overrideReason;
  }
  const { data: created, error } = await admin
    .from("amc_call_outs")
    .insert({
      contract_id: contract.id,
      entitlement_id: preview.entitlementId,
      priority: input.priority,
      channel: input.channel,
      reported_at: input.reportedAt,
      issue: input.issue,
      trade: input.trade ?? null,
      on_site_contact_name: input.onSiteContactName,
      on_site_contact_phone: input.onSiteContactPhone,
      coverage,
      /*
        Booked as covered by decision: that reason first, so "Covered" is not
        shown over "The AMC does not include call outs of this kind" alone
        (2 Dec 2026). The rule's own reasons stay after it, for the record.
      */
      coverage_reasons: overrideReason
        ? [`Covered by decision: ${overrideReason.replace(/\.$/, "")}.`, ...preview.reasons.filter((r) => !/^chargeable\.?$/i.test(r.trim())), ...preview.chargeableExtras]
        : [...preview.reasons, ...preview.chargeableExtras],
      coverage_override_reason: overrideReason,
      coverage_override_by: overrideReason ? actor.id : null,
      sla_attend_due_at: preview.sla.attendDueAt,
      sla_schedule_due_at: preview.sla.scheduleDueAt,
      created_by: actor.id,
      /* DEV-495: only on a handyman job, so an ordinary call out books as before the column exists. */
      ...(input.handymanTeams ? { handyman_teams: input.handymanTeams } : {}),
    })
    .select("id, call_out_no, created_at")
    .single<Row>();
  if (error) {
    if (input.handymanTeams && (error.code === "42703" || error.code === "PGRST204")) {
      throw new ContractError("Handyman jobs need a database update first (migration 20261124120000). Ask an admin to apply it.", 409);
    }
    throw fail(error);
  }
  const id = String(created.id);
  const callOutNo = String(created.call_out_no);

  /* A covered booking holds a unit until the work is done (BRD 5.14). */
  let reserved = false;
  if (preview.reserves && preview.entitlementId) {
    const { data: res, error: resError } = await admin
      .from("amc_entitlement_usage")
      .insert({
        contract_id: contract.id,
        entitlement_id: preview.entitlementId,
        kind: "reserve",
        quantity: 1,
        occurred_at: input.reportedAt,
        source: "system",
        call_out_id: id,
        notes: `Booked by call out ${callOutNo}`,
        created_by: actor.id,
      })
      .select("id")
      .single<Row>();
    if (resError) {
      /* Someone used the last unit meanwhile: the call out stands, as chargeable. */
      await admin
        .from("amc_call_outs")
        .update({ coverage: overrideReason ? "covered" : "chargeable", coverage_reasons: ["Chargeable.", "The allowance was used up while this call out was being logged."] })
        .eq("id", id);
      coverage = overrideReason ? "covered" : "chargeable";
    } else {
      await admin.from("amc_call_outs").update({ reservation_id: String(res.id) }).eq("id", id);
      reserved = true;
      await notifyEntitlementState(admin, contract.id, preview.entitlementId, actor);
    }
  }

  const label = `${callOutNo} (${CALL_OUT_PRIORITY_LABELS[input.priority]})`;
  const supervisors = callOutSupervisors(config);
  const dueAt = slaDueAt(preview.sla) ?? new Date(Date.now() + 24 * 3_600_000).toISOString();
  await openAmcTodo(
    admin,
    {
      kind: "call_out",
      entityType: "call_out",
      entityId: id,
      dedupeKey: `call_out:${id}`,
      title: `Call out ${label}: ${contract.customerName}`,
      description: `${input.issue.slice(0, 300)}\n${contract.propertyLabel}. ${coverage === "covered" ? "Covered" : "Chargeable"}. Attend by ${new Date(dueAt).toLocaleString("en-GB", { timeZone: "Asia/Dubai" })}.`,
      ownerId: contract.ownerId ?? actor.id ?? supervisors[0] ?? "",
      assigneeIds: [contract.ownerId, actor.id].filter((v): v is string => Boolean(v)),
      dueAt,
      escalateAt: dueAt,
      createdBy: actor.id,
    },
    config,
  ).catch((e) => console.error("[amc:call-outs] to-do not opened:", e instanceof Error ? e.message : e));
  await notifyUsers(admin, {
    event: "call_out_logged",
    userIds: [contract.ownerId, ...(input.priority === "emergency" ? supervisors : [])].filter((v): v is string => Boolean(v) && v !== actor.id),
    title: `Call out logged: ${label}`,
    body: `${contract.customerName}, ${contract.propertyLabel}: ${input.issue.slice(0, 200)}`,
    link: `/extensions/amc-contracts/visits/${id}`,
    entityType: "call_out",
    entityId: id,
    contractId: contract.id,
    dedupeKey: `call_out_logged:${id}`,
  });
  await recordAmcAudit(admin, {
    entityType: "call_out",
    entityId: id,
    eventType: "call_out_logged",
    actorId: actor.id,
    actorLabel: actor.label,
    justification: overrideReason,
    payload: { contractId: contract.id, priority: input.priority, coverage, reasons: preview.reasons, reserved, override: Boolean(overrideReason) },
  });

  /* The acknowledgement (BRD 6.3), prepared for WhatsApp. */
  const values = {
    "Client name": str(contract.customer.customerName) ?? contract.customerName ?? "customer",
    "Call out no": callOutNo,
    Property: contract.propertyLabel,
    Priority: CALL_OUT_PRIORITY_LABELS[input.priority],
    "Coverage line":
      coverage === "covered"
        ? "This visit is covered by your AMC."
        : `This visit is chargeable${preview.reasons[1] ? ` (${preview.reasons[1].replace(/\.$/, "")})` : ""}; we will confirm the charge before the visit.`,
  };
  const message = fillTemplate(templateText("messageCallOutAcknowledgement", config.templates)!.body, values).trim();
  const phone = input.onSiteContactPhone ?? str(contract.customer.customerPhone);
  if (contract.submissionId) {
    await recordSend(admin, {
      submissionId: contract.submissionId,
      versionNo: 1,
      document: "call_out_acknowledgement",
      channel: "whatsapp",
      recipients: phone ? [{ name: values["Client name"], address: phone }] : [],
      outcome: phone ? "prepared" : "no_recipient",
      detail: `Call out ${callOutNo}`,
      sentBy: actor.id,
    });
  }
  return {
    id,
    callOutNo,
    coverage,
    reserved,
    reasons: preview.reasons,
    chargeableExtras: preview.chargeableExtras,
    message,
    whatsapp: phone ? whatsappUrl(phone, message) : null,
    loggedInTime: loggedInTime(input.priority, input.reportedAt, String(created.created_at), config.sla.emergencyLogMinutes),
  };
}

/* ------------------------------------------------------------------ */
/* Reading                                                             */
/* ------------------------------------------------------------------ */

const CALL_OUT_COLUMNS =
  "id, call_out_no, contract_id, entitlement_id, priority, channel, reported_at, issue, trade, on_site_contact_name, on_site_contact_phone, coverage, coverage_reasons, coverage_override_reason, reservation_id, " +
  "status, status_reason, sla_attend_due_at, sla_schedule_due_at, sla_met, scheduled_start, scheduled_end, technician_ids, lead_technician_id, attended_at, diagnosis, resolution, parts_needed, pending_works, " +
  "resolved_at, closed_at, misuse_flag, misuse_note, acknowledged_at, created_at, " +
  "contract:amc_contracts!amc_call_outs_contract_id_fkey(id, status, contract_number, proposal_number, customer_name, property_label, customer, submission:amc_submissions!amc_contracts_submission_id_fkey(id, owner_id))";

export interface CallOutRecord {
  id: string;
  callOutNo: string;
  contractId: string;
  contractNumber: string;
  customerName: string;
  propertyLabel: string;
  ownerId: string | null;
  priority: CallOutPriority;
  channel: string;
  reportedAt: string;
  issue: string;
  trade: Trade | null;
  onSiteContactName: string | null;
  onSiteContactPhone: string | null;
  coverage: "covered" | "chargeable";
  coverageReasons: string[];
  coverageOverrideReason: string | null;
  reserved: boolean;
  status: CallOutStatus;
  statusReason: string | null;
  attendDueAt: string | null;
  scheduleDueAt: string | null;
  slaState: SlaState | null;
  scheduledStart: string | null;
  scheduledEnd: string | null;
  technicianIds: string[];
  attendedAt: string | null;
  diagnosis: string | null;
  resolution: string | null;
  partsNeeded: string | null;
  pendingWorks: Array<{ description: string; reason: string }>;
  resolvedAt: string | null;
  closedAt: string | null;
  misuseFlag: boolean;
  misuseNote: string | null;
  acknowledgedAt: string | null;
  createdAt: string;
  /** Lists only (25 Nov 2026): the FSM quotation number is still owed ("needed"), or follows after closing ("to_follow"). */
  fsmQuotation?: FsmQuotationFlag | null;
}

function mapCallOut(r: Row, config: AmcConfig, now: Date): CallOutRecord {
  const c = one(r.contract) ?? {};
  const base = {
    reportedAt: String(r.reported_at),
    attendedAt: str(r.attended_at),
    attendDueAt: str(r.sla_attend_due_at),
    scheduleDueAt: str(r.sla_schedule_due_at),
    status: r.status as CallOutStatus,
    slaMet: r.sla_met === null || r.sla_met === undefined ? null : Boolean(r.sla_met),
  };
  return {
    id: String(r.id),
    callOutNo: String(r.call_out_no),
    contractId: String(r.contract_id),
    contractNumber: String(c.contract_number ?? c.proposal_number ?? ""),
    customerName: String(c.customer_name ?? ""),
    propertyLabel: String(c.property_label ?? ""),
    ownerId: str(one(c.submission)?.owner_id),
    priority: r.priority as CallOutPriority,
    channel: String(r.channel),
    issue: String(r.issue),
    trade: (str(r.trade) as Trade | null) ?? null,
    onSiteContactName: str(r.on_site_contact_name),
    onSiteContactPhone: str(r.on_site_contact_phone),
    coverage: r.coverage as "covered" | "chargeable",
    coverageReasons: strings(r.coverage_reasons),
    coverageOverrideReason: str(r.coverage_override_reason),
    reserved: Boolean(r.reservation_id),
    statusReason: str(r.status_reason),
    ...base,
    slaState: slaState(base, now, config.sla.atRiskPercent),
    scheduledStart: str(r.scheduled_start),
    scheduledEnd: str(r.scheduled_end),
    technicianIds: strings(r.technician_ids),
    diagnosis: str(r.diagnosis),
    resolution: str(r.resolution),
    partsNeeded: str(r.parts_needed),
    pendingWorks: (r.pending_works ?? []) as CallOutRecord["pendingWorks"],
    resolvedAt: str(r.resolved_at),
    closedAt: str(r.closed_at),
    misuseFlag: Boolean(r.misuse_flag),
    misuseNote: str(r.misuse_note),
    acknowledgedAt: str(r.acknowledged_at),
    createdAt: String(r.created_at),
  };
}

export async function listCallOuts(
  admin: Admin,
  filter: { contractId?: string | null; open?: boolean; ownerId?: string | null },
  config: AmcConfig,
  now = new Date(),
): Promise<{ migrated: boolean; callOuts: CallOutRecord[] }> {
  /*
    Someone who sees only their own contracts: filtered in the query (through the contract's proposal owner),
    not after the 500 newest of everyone's, which left out their older call outs.
  */
  const columns = filter.ownerId
    ? CALL_OUT_COLUMNS.replace("contract:amc_contracts!amc_call_outs_contract_id_fkey(", "contract:amc_contracts!amc_call_outs_contract_id_fkey!inner(").replace(
        "submission:amc_submissions!amc_contracts_submission_id_fkey(owner_id)",
        "submission:amc_submissions!amc_contracts_submission_id_fkey!inner(owner_id)",
      )
    : CALL_OUT_COLUMNS;
  let q = admin.from("amc_call_outs").select(columns).order("reported_at", { ascending: false }).limit(500);
  if (filter.ownerId) q = q.eq("contract.submission.owner_id", filter.ownerId);
  if (filter.contractId) q = q.eq("contract_id", filter.contractId);
  if (filter.open) q = q.in("status", [...OPEN_CALL_OUT_STATUSES]);
  const { data, error } = await q;
  if (error) {
    if (notMigrated(error)) return { migrated: false, callOuts: [] };
    throw fail(error);
  }
  let rows = ((data ?? []) as unknown as Row[]).map((r) => mapCallOut(r, config, now));
  if (filter.ownerId) rows = rows.filter((r) => r.ownerId === filter.ownerId);
  /* Which still owe their FSM quotation number, to say so in the list (25 Nov 2026). */
  const flags = await fsmQuotationFlags(admin, rows.map((r) => r.id)).catch(() => new Map<string, FsmQuotationFlag>());
  rows = rows.map((r) => ({ ...r, fsmQuotation: flags.get(r.id) ?? null }));
  return { migrated: true, callOuts: rows };
}

/**
 * The acknowledgement (BRD 6.3) by the channel the coordinator picks
 * (17 Nov 2026): emailed, prepared for WhatsApp, or the text to copy. It is
 * built from the call out as logged; once handed over it counts as sent.
 */
async function sendAcknowledgement(admin: Admin, row: Row, channel: SendChannel, config: AmcConfig, actor: Actor) {
  const contract = one(row.contract) ?? {};
  const customer = (contract.customer ?? {}) as Row;
  const reasons = strings(row.coverage_reasons);
  const callOutNo = String(row.call_out_no);
  const values = {
    "Client name": str(customer.customerName) ?? str(contract.customer_name) ?? "customer",
    "Call out no": callOutNo,
    Property: String(contract.property_label ?? ""),
    Priority: CALL_OUT_PRIORITY_LABELS[row.priority as CallOutPriority],
    "Coverage line":
      row.coverage === "covered"
        ? "This visit is covered by your AMC."
        : `This visit is chargeable${reasons[1] ? ` (${reasons[1].replace(/\.$/, "")})` : ""}; we will confirm the charge before the visit.`,
  };
  const message = fillTemplate(templateText("messageCallOutAcknowledgement", config.templates)!.body, values).trim();
  const phone = str(row.on_site_contact_phone) ?? str(customer.customerPhone);
  const to = str(customer.customerEmail)?.trim() ?? null;
  let outcome = initialOutcome(channel);
  if (channel === "email" && to) {
    try {
      await sendEmail({
        to,
        subject: `Yalla Fix It call out ${callOutNo}: we have your request`,
        html: clientEmailHtml({
          eyebrow: "AMC call out",
          heading: `Call out ${callOutNo}`,
          paragraphs: message.split(/\n{2,}/).map((b) => escapeEmailHtml(b).replace(/\n/g, "<br>")),
          details: [],
        }),
      });
      outcome = "sent";
    } catch (e) {
      outcome = "failed";
      console.error("[amc:call-outs] acknowledgement email failed:", e instanceof Error ? e.message.slice(0, 200) : e);
    }
  }
  if (outcome !== "failed" && outcome !== "no_recipient") {
    await admin.from("amc_call_outs").update({ acknowledged_at: new Date().toISOString() }).eq("id", String(row.id)).is("acknowledged_at", null);
  }
  const submissionId = str(one(contract.submission)?.id);
  if (submissionId) {
    await recordSend(admin, {
      submissionId,
      versionNo: 1,
      document: "call_out_acknowledgement",
      channel,
      recipients: channel === "email" ? (to ? [{ name: values["Client name"], address: to }] : []) : channel === "whatsapp" && phone ? [{ name: values["Client name"], address: phone }] : [],
      outcome,
      detail: `Call out ${callOutNo}`,
      sentBy: actor.id,
    });
  }
  return { ok: true as const, outcome, message, whatsapp: phone ? whatsappUrl(phone, message) : null, link: null };
}

async function loadCallOut(admin: Admin, id: string): Promise<Row> {
  const { data, error } = await admin.from("amc_call_outs").select(CALL_OUT_COLUMNS).eq("id", id).maybeSingle<Row>();
  if (error) throw fail(error);
  if (!data) throw new ContractError("Call out not found.", 404);
  return data;
}

export async function callOutOwner(admin: Admin, id: string): Promise<{ found: boolean; ownerId: string | null }> {
  const { data } = await admin
    .from("amc_call_outs")
    .select("id, contract:amc_contracts!amc_call_outs_contract_id_fkey(submission:amc_submissions!amc_contracts_submission_id_fkey(owner_id))")
    .eq("id", id)
    .maybeSingle<Row>();
  if (!data) return { found: false, ownerId: null };
  return { found: true, ownerId: str(one(one(data.contract)?.submission)?.owner_id) };
}

export interface WorkPhoto {
  id: string;
  kind: string;
  /** What the photo is, as named on the mobile app (migration 20261116100000); older photos have none. */
  category: string | null;
  caption: string | null;
  url: string | null;
  createdAt: string;
}

/** The links last ten minutes on the portal; the mobile app keeps an opened job, so it asks for longer. */
export async function workPhotos(admin: Admin, owner: { callOutId?: string; additionalWorkId?: string }, linkSeconds = 600): Promise<WorkPhoto[]> {
  /* Every column: the category is read once its column exists, without failing before. */
  let q = admin.from("amc_work_photos").select("*").order("created_at");
  q = owner.callOutId ? q.eq("call_out_id", owner.callOutId) : q.eq("additional_work_id", String(owner.additionalWorkId));
  const { data } = await q;
  const rows = (data ?? []) as Row[];
  const urls = new Map<string, string>();
  if (rows.length) {
    const { data: signed } = await admin.storage.from(AMC_DOCUMENTS_BUCKET).createSignedUrls(rows.map((p) => String(p.storage_path)), linkSeconds);
    for (const s of signed ?? []) if (s.path && s.signedUrl) urls.set(s.path, s.signedUrl);
  }
  return rows.map((p) => ({
    id: String(p.id),
    kind: String(p.kind),
    category: str(p.category),
    caption: str(p.caption),
    url: urls.get(String(p.storage_path)) ?? null,
    createdAt: String(p.created_at),
  }));
}

export async function callOutDetail(admin: Admin, id: string, config: AmcConfig, now = new Date()) {
  /* The photos and the additional works need only the id: started with the call out, not after its contract. */
  const sideReads = Promise.all([
    workPhotos(admin, { callOutId: id }),
    admin.from("amc_additional_works").select("id, work_no, status, finding, total, risk").eq("call_out_id", id).order("created_at"),
  ]);
  sideReads.catch(() => undefined);
  const row = await loadCallOut(admin, id);
  const record = mapCallOut(row, config, now);
  const contract = await loadCallOutContract(admin, record.contractId);
  const e = contract.entitlements.find((x) => x.id === str(row.entitlement_id)) ?? null;
  const [photos, { data: works }] = await sideReads;
  /* DEV-495: a handyman job's teams and hours (null otherwise, or before 20261124120000). */
  const handyman = await handymanFacts(admin, id).catch(() => null);
  /* DEV-508: the FSM quotation number, owed or not, or why it closed without one (25 Nov 2026). */
  const fsmQuotation = await fsmQuotationState(admin, "call_out", id).catch(() => null);
  return {
    callOut: record,
    handyman,
    fsmQuotation,
    allowance: e ? { serviceLabel: e.serviceLabel, ...allowanceBalance(e), nearZero: nearZero(allowanceBalance(e), config.allowances.warningRemaining) } : null,
    photos,
    additionalWorks: ((works ?? []) as Row[]).map((w) => ({ id: String(w.id), workNo: String(w.work_no), status: String(w.status), finding: String(w.finding), total: Number(w.total ?? 0), risk: String(w.risk) })),
    loggedInTime: loggedInTime(record.priority, record.reportedAt, record.createdAt, config.sla.emergencyLogMinutes),
    minorFixHours: config.sla.minorFixHours,
  };
}

/* ------------------------------------------------------------------ */
/* Actions                                                             */
/* ------------------------------------------------------------------ */

async function setStatus(admin: Admin, row: Row, to: CallOutStatus, changes: Row, actor: Actor, reason: string | null = null) {
  const from = row.status as CallOutStatus;
  const { data, error } = await admin
    .from("amc_call_outs")
    .update({ ...changes, status: to, updated_at: new Date().toISOString() })
    .eq("id", String(row.id))
    .eq("status", from)
    .select("id");
  if (error) throw fail(error);
  if (!data?.length) throw new ContractError("Someone else changed this call out. Reload and try again.", 409);
  await recordStatusChange(admin, { entityType: "call_out", entityId: String(row.id), from, to, reason, actor });
}

/* ------------------------------------------------------------------ */
/* Handyman hours (DEV-495)                                            */
/* ------------------------------------------------------------------ */

/** A handyman job's teams and recorded hours; null for an ordinary call out, or before 20261124120000. */
export async function handymanFacts(
  admin: Admin,
  id: string,
): Promise<{ teams: number; fromCrew: boolean; hoursUsed: number | null; hoursChargeable: number | null } | null> {
  const { data, error } = await admin.from("amc_call_outs").select("handyman_teams, hours_used, hours_chargeable, technician_ids").eq("id", id).maybeSingle<Row>();
  if (error || !data || data.handyman_teams === null || data.handyman_teams === undefined) return null;
  const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  /* The teams are the crew's technicians (24 Nov 2026); handyman_teams marks the job and holds the booking's count. */
  const crew = teamsFromCrew(Array.isArray(data.technician_ids) ? (data.technician_ids as unknown[]).map(String) : [], Number(data.handyman_teams));
  return { ...crew, hoursUsed: num(data.hours_used), hoursChargeable: num(data.hours_chargeable) };
}

/** A handyman job's free hours left now and whether it was booked as covered (the close dialog's chargeable hours). */
export async function handymanHoursLeft(admin: Admin, id: string): Promise<{ hoursLeft: number | null; covered: boolean }> {
  const { data } = await admin.from("amc_call_outs").select("coverage, entitlement_id").eq("id", id).maybeSingle<Row>();
  const covered = data?.coverage === "covered";
  return { covered, hoursLeft: covered ? await hoursLeft(admin, str(data?.entitlement_id)) : 0 };
}

/** The hours left on an entitlement now (null: not counted). */
async function hoursLeft(admin: Admin, entitlementId: string | null): Promise<number | null> {
  if (!entitlementId) return 0;
  const { data } = await admin.from("amc_contract_entitlements").select("included_quantity, used_quantity, reserved_quantity").eq("id", entitlementId).maybeSingle<Row>();
  if (!data || data.included_quantity === null) return null;
  return Math.max(0, Number(data.included_quantity) - Number(data.used_quantity ?? 0) - Number(data.reserved_quantity ?? 0));
}

/**
 * Records a handyman job's team-hours at closing: the coordinator's whole
 * hours (or those already recorded), split into what the free hours cover
 * and what is left for the client. Null for an ordinary call out.
 */
async function recordHandymanHours(admin: Admin, row: Row, hoursUsed: number | null, actor: Actor) {
  const id = String(row.id);
  const facts = await handymanFacts(admin, id);
  if (!facts) return null;
  const used = hoursUsed ?? facts.hoursUsed;
  if (used === null) throw new ContractError("Record the hours used: the team-hours, rounded to the nearest whole hour.", 409);
  /* A chargeable job (no hours left when booked) uses none of the allowance. */
  const split = row.coverage === "covered" ? splitHandymanHours(used, await hoursLeft(admin, str(row.entitlement_id))) : { covered: 0, chargeable: used };
  const { error } = await admin.from("amc_call_outs").update({ hours_used: used, hours_chargeable: split.chargeable, updated_at: new Date().toISOString() }).eq("id", id);
  if (error) throw fail(error);
  if (used !== facts.hoursUsed) {
    await recordAmcAudit(admin, {
      entityType: "call_out",
      entityId: id,
      eventType: "handyman_hours_recorded",
      actorId: actor.id,
      actorLabel: actor.label,
      payload: { teams: facts.teams, hoursUsed: used, covered: split.covered, chargeable: split.chargeable, previous: facts.hoursUsed },
    });
  }
  return { teams: facts.teams, hoursUsed: used, ...split };
}

/** The covered team-hours come off the free hours. */
async function consumeHandymanHours(admin: Admin, row: Row, hours: { teams: number; covered: number; chargeable: number }, note: string, actor: Actor) {
  const entitlementId = str(row.entitlement_id);
  if (!entitlementId || hours.covered <= 0) return;
  const { error } = await admin.from("amc_entitlement_usage").insert({
    contract_id: String(row.contract_id),
    entitlement_id: entitlementId,
    kind: "consumption",
    quantity: hours.covered,
    occurred_at: new Date().toISOString(),
    source: "system",
    call_out_id: String(row.id),
    notes: `${note}: ${hours.covered} team-hour${hours.covered === 1 ? "" : "s"} (${hours.teams} team${hours.teams === 1 ? "" : "s"})${hours.chargeable ? `, ${hours.chargeable} beyond the allowance chargeable` : ""}`,
    created_by: actor.id,
  });
  if (error) {
    if (error.code === "23505") return; /* already settled */
    console.warn("[amc:call-outs] handyman hours not settled:", error.message);
    return;
  }
  await notifyEntitlementState(admin, String(row.contract_id), entitlementId, actor);
}

async function settleReservation(admin: Admin, row: Row, kind: "consumption" | "release", note: string, actor: Actor) {
  const reservationId = str(row.reservation_id);
  const entitlementId = str(row.entitlement_id);
  if (!entitlementId) return;
  if (kind === "release" && !reservationId) return;
  const { error } = await admin.from("amc_entitlement_usage").insert({
    contract_id: String(row.contract_id),
    entitlement_id: entitlementId,
    kind,
    quantity: 1,
    reservation_id: reservationId,
    occurred_at: new Date().toISOString(),
    source: "system",
    call_out_id: String(row.id),
    notes: note,
    created_by: actor.id,
  });
  if (error) {
    if (error.code === "23505") return; /* already settled */
    console.warn("[amc:call-outs] allowance not settled:", error.message);
    return;
  }
  await notifyEntitlementState(admin, String(row.contract_id), entitlementId, actor);
}

/**
 * What a call out needs of its crew: its trade, the area, and the property's
 * security clearances (as a PPM visit: lib/server/amc/visits.ts).
 */
export async function callOutNeed(admin: Admin, row: Row, trades: Trade[], date: string) {
  const { data: c } = await admin.from("amc_contracts").select("property, property_id").eq("id", String(row.contract_id)).maybeSingle<Row>();
  const property = (c?.property ?? {}) as Row;
  const { data: rules } = c?.property_id
    ? await admin.from("amc_property_access_rules").select("access_type, issuer").eq("property_id", String(c.property_id)).eq("active", true)
    : { data: [] as Row[] };
  return {
    trades,
    date,
    area: str(property.community) ?? str(property.propertyDetail) ?? null,
    accessTypes: ((rules ?? []) as Row[]).filter((r) => r.access_type === "security_clearance").map((r) => str(r.issuer) ?? "Security clearance"),
  };
}

/**
 * Who can do a contract's work in one trade at a slot: the technicians with
 * the trade (or an expired certificate for it), free or why not, the
 * suggested crew, and how many on the roster have the trade (for "why
 * nobody"). Call outs and additional work ask the same question.
 */
export async function crewSuggestion(
  admin: Admin,
  input: { contractId: string; trade: Trade | null; date: string; time: string; durationMinutes: number; ignoreIds: string[] },
) {
  const trades = input.trade ? [input.trade] : [];
  const need = await callOutNeed(admin, { contract_id: input.contractId }, trades, input.date);
  const fits = await crewFitsForSlot(admin, need, dubaiSlot(input.date, input.time, input.durationMinutes), null, input.ignoreIds);
  /*
    The whole roster (19 Nov 2026): a technician is not checked for AMC
    access. Those with a confirmed AMC skill for the trade rank first and
    make the suggestion; busy or away ones still show why.
  */
  return {
    noTrade: !trades.length,
    fits: [...fits].sort((a, b) => b.covers.length - a.covers.length || b.score - a.score),
    /* No "nobody has the AMC skill" gap: nobody needs it here (19 Nov 2026). */
    suggested: { ...suggestCrew(fits, trades), uncovered: [] as Trade[] },
    skilledByTrade: Object.fromEntries(trades.map((trade) => [trade, fits.filter((f) => f.covers.includes(trade)).length])),
    rosterSize: fits.length,
  };
}

/**
 * Checks a chosen crew for a slot as a call out's is checked: nobody
 * blocked (leave, double booking, access, competence), and a reason when it
 * is not the suggested crew. Returns the slot to store.
 */
export async function checkCrewForSlot(
  admin: Admin,
  input: { contractId: string; trade: Trade | null; date: string; time: string; durationMinutes: number; technicianIds: string[]; overrideReason: string | null; ignoreIds: string[] },
) {
  const slot = dubaiSlot(input.date, input.time, input.durationMinutes);
  const trades = input.trade ? [input.trade] : [];
  const need = await callOutNeed(admin, { contract_id: input.contractId }, trades, input.date);
  const fits = await crewFitsForSlot(admin, need, slot, input.technicianIds, input.ignoreIds);
  const problems = assignmentProblems(fits);
  if (problems.length) throw new ContractError(problems.join(" "), 409);
  const suggested = suggestCrew(await crewFitsForSlot(admin, need, slot, null, input.ignoreIds), trades).technicianIds;
  const same = suggested.length === input.technicianIds.length && suggested.every((t) => input.technicianIds.includes(t));
  if (suggested.length && !same && !input.overrideReason) throw new ContractError("This is not the suggested crew: say why it was chosen instead.", 400);
  return slot;
}

/* Start visit (17 Nov 2026): the office starts a call out, as a planned visit, before the crew attends it. */
async function startedByOffice(admin: Admin, id: string): Promise<boolean> {
  const { data, error } = await admin.from("amc_call_outs").select("started_at").eq("id", id).maybeSingle<Row>();
  if (error && (error.code === "42703" || error.code === "PGRST204" || /started_at/.test(error.message ?? ""))) return true;
  if (error) throw fail(error);
  return Boolean(data?.started_at);
}

export async function performCallOutAction(admin: Admin, id: string, action: CallOutAction, actor: Actor, config: AmcConfig) {
  const row = await loadCallOut(admin, id);
  const status = row.status as CallOutStatus;
  const no = String(row.call_out_no);
  const move = (to: CallOutStatus) => {
    if (!canMoveCallOut(status, to)) throw new ContractError(`Call out ${no} is ${status.replace(/_/g, " ")}: it cannot be ${to.replace(/_/g, " ")} now.`, 409);
  };

  switch (action.action) {
    case "schedule": {
      move("scheduled");
      const slot = dubaiSlot(action.date, action.time, action.durationMinutes);
      const trades = str(row.trade) ? [str(row.trade) as Trade] : [];
      const need = await callOutNeed(admin, row, trades, action.date);
      const fits = await crewFitsForSlot(admin, need, slot, action.technicianIds, [id]);
      const problems = assignmentProblems(fits);
      if (problems.length) throw new ContractError(problems.join(" "), 409);
      /* The same rule as a PPM visit (BRD 5.13 / 5.11): another crew than the suggested one needs a reason. */
      const suggested = suggestCrew(await crewFitsForSlot(admin, need, slot, null, [id]), trades).technicianIds;
      const same = suggested.length === action.technicianIds.length && suggested.every((t) => action.technicianIds.includes(t));
      if (suggested.length && !same && !action.overrideReason) {
        throw new ContractError("This is not the suggested crew: say why it was chosen instead.", 400);
      }
      /* DEV-493: inside the property's access lead time only when the user says to book anyway. */
      /* 3 Dec 2026: and against the property's entry days or hours. */
      await checkFieldLeadTime(admin, { kind: "call_out", id, contractId: String(row.contract_id), day: action.date, acknowledged: action.insideLeadTime, slot }, actor);
      await setStatus(admin, row, "scheduled", {
        scheduled_start: slot.start,
        scheduled_end: slot.end,
        technician_ids: action.technicianIds,
        lead_technician_id: action.technicianIds[0],
        assignment_override_reason: action.overrideReason,
        /* DEV-406: a non emergency meets its SLA by being booked in time; judged once, when first scheduled. */
        ...(status === "logged" && !str(row.sla_attend_due_at) ? { sla_met: scheduledInTime(str(row.sla_schedule_due_at), new Date().toISOString()) } : {}),
      }, actor);
      const rc = one(row.contract) ?? {};
      await alertCrewChange(admin, {
        kind: "call_out",
        id,
        what: `call out ${no}${row.priority === "emergency" ? " (emergency)" : ""}`,
        where: [str(rc.customer_name), str(rc.property_label)].filter(Boolean).join(", ") || no,
        before: { ids: Array.isArray(row.technician_ids) ? (row.technician_ids as unknown[]).map(String) : [], start: str(row.scheduled_start) },
        after: { ids: action.technicianIds, start: slot.start },
        actorId: actor.id,
      });
      return { ok: true as const };
    }
    case "attend": {
      move("attended");
      if (!(await startedByOffice(admin, id))) throw new ContractError(`Call out ${no} has not been started: start the visit first (crew and access in place).`, 409);
      if (Date.parse(action.attendedAt) < Date.parse(String(row.reported_at))) throw new ContractError("Attendance cannot be before the call.", 400);
      /* An emergency's SLA is its attendance; a non emergency's was judged when it was booked (DEV-406). */
      const due = str(row.sla_attend_due_at);
      const scheduleDue = str(row.sla_schedule_due_at);
      await setStatus(admin, row, "attended", {
        attended_at: action.attendedAt,
        ...(due
          ? { sla_met: Date.parse(action.attendedAt) <= Date.parse(due) }
          : status === "logged" && scheduleDue
            ? { sla_met: Date.parse(action.attendedAt) <= Date.parse(scheduleDue) }
            : {}),
        ...(action.technicianIds?.length ? { technician_ids: action.technicianIds } : {}),
      }, actor);
      await closeAmcTodos(admin, { entityType: "call_out", entityId: id, kind: "call_out" }, { status: "done", reason: "Attended" }).catch(() => 0);
      return { ok: true as const };
    }
    case "record": {
      if (status !== "attended" && status !== "pending_works" && status !== "quoted") {
        throw new ContractError(`Call out ${no} is ${status.replace(/_/g, " ")}: record the attendance first.`, 409);
      }
      if (action.outcome !== status) move(action.outcome);
      if (action.outcome === "pending_works" && !action.pendingWorks.length) throw new ContractError("List the pending works and why.", 400);
      const changes: Row = {
        diagnosis: action.diagnosis,
        resolution: action.resolution,
        parts_needed: action.partsNeeded,
        pending_works: action.pendingWorks,
        resolved_at: action.outcome === "resolved" ? new Date().toISOString() : null,
      };
      if (action.outcome === status) {
        const { error } = await admin.from("amc_call_outs").update({ ...changes, updated_at: new Date().toISOString() }).eq("id", id);
        if (error) throw fail(error);
      } else await setStatus(admin, row, action.outcome, changes, actor);
      return {
        ok: true as const,
        suggestAdditionalWork: needsAdditionalWork(
          { priority: row.priority as CallOutPriority, minutesOnSite: action.minutesOnSite ?? null, partsNeeded: Boolean(action.partsNeeded) },
          config.sla.minorFixHours,
        ),
      };
    }
    case "set_fsm_quotation": {
      await setFsmQuotation(admin, "call_out", id, action.fsmQuotationNo, actor);
      return { ok: true as const };
    }
    case "close": {
      move("closed");
      /* DEV-508: a chargeable call out closes with its FSM quotation number. */
      if (action.fsmQuotationNo) await setFsmQuotation(admin, "call_out", id, action.fsmQuotationNo, actor);
      /* DEV-495: a handyman job closes with its team-hours; any beyond the hours left are chargeable (and need the quotation). */
      const handyman = await recordHandymanHours(admin, row, action.hoursUsed ?? null, actor);
      /* Without the number only with a reason (not chargeable, or the number follows), kept once it has closed. */
      const skipped = await assertFsmQuotation(admin, "call_out", id, action.fsmQuotationNo ? null : (action.fsmQuotationSkip ?? null));
      const { data: works } = await admin.from("amc_additional_works").select("work_no, status").eq("call_out_id", id);
      const open = ((works ?? []) as Row[]).filter((w) => !(SETTLED_ADDITIONAL_WORK as readonly string[]).includes(String(w.status)));
      if (open.length) {
        throw new ContractError(`The call out stays open until its additional work is done or declined (${open.map((w) => String(w.work_no)).join(", ")}).`, 409);
      }
      await setStatus(admin, row, "closed", { closed_at: new Date().toISOString(), closed_by: actor.id }, actor, action.note);
      /* The call out as a completed FSM work order: Non Billable when covered, Chargeable with its quotation (1 Dec 2026). */
      {
        const { queueAmcJobToFsm } = await import("@/lib/server/amc/fsm-work-orders");
        queueAmcJobToFsm(admin, "call_out", id, actor);
      }
      if (skipped) await recordFsmQuotationSkip(admin, "call_out", id, skipped, actor);
      /* The visit was delivered: a covered call out consumes its unit (an unlimited one is counted). */
      if (handyman) await consumeHandymanHours(admin, row, handyman, `Handyman job ${no} closed`, actor);
      else if (row.coverage === "covered") await settleReservation(admin, row, "consumption", `Call out ${no} closed`, actor);
      else if (row.reservation_id) await settleReservation(admin, row, "release", `Call out ${no} closed as chargeable`, actor);
      await closeAmcTodos(admin, { entityType: "call_out", entityId: id, kind: "call_out" }, { status: "done", reason: "Closed" }).catch(() => 0);
      return { ok: true as const };
    }
    case "cancel": {
      move("cancelled");
      /* Started by the office (18 Nov 2026): the crew is on the way or on site, so it is finished and closed, not cancelled. */
      {
        const { data: started, error: startedError } = await admin.from("amc_call_outs").select("started_at").eq("id", id).maybeSingle<Row>();
        if (!startedError && str(started?.started_at)) throw new ContractError(`Call out ${no} has been started, so it can no longer be cancelled.`, 409);
      }
      await setStatus(admin, row, "cancelled", { status_reason: action.reason, closed_at: new Date().toISOString(), closed_by: actor.id }, actor, action.reason);
      await settleReservation(admin, row, "release", `Call out ${no} cancelled: ${action.reason}`, actor);
      await closeAmcTodos(admin, { entityType: "call_out", entityId: id, kind: "call_out" }, { status: "canceled", reason: "Cancelled" }).catch(() => 0);
      return { ok: true as const };
    }
    case "flag_misuse": {
      if (row.priority !== "emergency") throw new ContractError("Only an emergency call out can be flagged as misuse of the emergency line.", 400);
      const { error } = await admin.from("amc_call_outs").update({ misuse_flag: true, misuse_note: action.note, updated_at: new Date().toISOString() }).eq("id", id);
      if (error) throw fail(error);
      await recordAmcAudit(admin, { entityType: "call_out", entityId: id, eventType: "call_out_misuse_flagged", actorId: actor.id, actorLabel: actor.label, justification: action.note });
      return { ok: true as const };
    }
    case "acknowledged": {
      const { error } = await admin.from("amc_call_outs").update({ acknowledged_at: new Date().toISOString() }).eq("id", id).is("acknowledged_at", null);
      if (error) throw fail(error);
      return { ok: true as const };
    }
    case "send_acknowledgement":
      return sendAcknowledgement(admin, row, action.channel, config, actor);
    case "update_details": {
      /* Edit (30 Nov 2026): the reported issue, trade and on-site contact. A closed or cancelled call out keeps what it had. */
      if (status === "closed" || status === "cancelled") throw new ContractError(`Call out ${no} is ${status}: its details can no longer be changed.`, 409);
      const before = { issue: str(row.issue), trade: str(row.trade), onSiteContactName: str(row.on_site_contact_name), onSiteContactPhone: str(row.on_site_contact_phone) };
      const after = { issue: action.issue, trade: action.trade ?? null, onSiteContactName: action.onSiteContactName, onSiteContactPhone: action.onSiteContactPhone };
      const changed = (Object.keys(after) as (keyof typeof after)[]).filter((k) => (before[k] ?? null) !== (after[k] ?? null));
      if (!changed.length) return { ok: true as const };
      const { error } = await admin
        .from("amc_call_outs")
        .update({ issue: after.issue, trade: after.trade, on_site_contact_name: after.onSiteContactName, on_site_contact_phone: after.onSiteContactPhone, updated_at: new Date().toISOString() })
        .eq("id", id);
      if (error) throw fail(error);
      const FIELD_WORDS = { issue: "issue", trade: "trade", onSiteContactName: "on-site contact", onSiteContactPhone: "on-site phone" } as const;
      await recordAmcAudit(admin, {
        entityType: "call_out",
        entityId: id,
        eventType: "call_out_details_changed",
        actorId: actor.id,
        actorLabel: actor.label,
        justification: `Changed: ${[...new Set(changed.map((k) => FIELD_WORDS[k]))].join(", ")}`,
        payload: { before, after },
      });
      return { ok: true as const };
    }
  }
}

/* ------------------------------------------------------------------ */
/* Photos (call outs and additional works share the table)             */
/* ------------------------------------------------------------------ */

const PHOTOS_PER_RECORD = 30;

export async function addWorkPhoto(
  admin: Admin,
  owner: { callOutId: string } | { additionalWorkId: string },
  input: {
    bytes: Uint8Array;
    kind: "reported" | "before" | "after" | "finding" | "other";
    caption: string | null;
    /** What the photo is, named on the mobile app. */
    category?: string | null;
    /** The mobile app names its photos, so a replay after a lost response finds the photo already there. */
    id?: string | null;
  },
  actor: Actor,
): Promise<{ id: string; duplicate?: true }> {
  const column0 = "callOutId" in owner ? "call_out_id" : "additional_work_id";
  const owner0 = "callOutId" in owner ? owner.callOutId : owner.additionalWorkId;
  if (input.id) {
    const { data: existing } = await admin.from("amc_work_photos").select("id, call_out_id, additional_work_id").eq("id", input.id).maybeSingle<Row>();
    if (existing) {
      if (String(existing[column0]) !== owner0) throw new ContractError("That photo belongs to another job.", 409);
      return { id: input.id, duplicate: true };
    }
  }
  if (input.bytes.byteLength === 0) throw new ContractError("The file is empty.", 400);
  if (input.bytes.byteLength > AMC_PHOTO_MAX_BYTES) throw new ContractError("A photo can be at most 10 MB.", 400);
  const type = detectImageType(input.bytes);
  if (!type) throw new ContractError("Only JPEG, PNG or WebP photos can be added.", 400);
  const column = "callOutId" in owner ? "call_out_id" : "additional_work_id";
  const ownerId = "callOutId" in owner ? owner.callOutId : owner.additionalWorkId;
  const { count } = await admin.from("amc_work_photos").select("id", { count: "exact", head: true }).eq(column, ownerId);
  if ((count ?? 0) >= PHOTOS_PER_RECORD) throw new ContractError(`At most ${PHOTOS_PER_RECORD} photos.`, 409);
  const id = input.id ?? randomUUID();
  const path = `${column === "call_out_id" ? "call-outs" : "additional-works"}/${ownerId}/${id}.${PHOTO_EXTENSION[type]}`;
  const { error: upload } = await admin.storage.from(AMC_DOCUMENTS_BUCKET).upload(path, input.bytes, { contentType: type, upsert: false });
  if (upload) throw new ContractError(`Could not store the photo: ${upload.message}`, 500);
  const row = {
    id,
    [column]: ownerId,
    kind: input.kind,
    storage_path: path,
    content_type: type,
    byte_size: input.bytes.byteLength,
    file_sha256: createHash("sha256").update(input.bytes).digest("hex"),
    caption: input.caption,
    uploaded_by: actor.id,
  };
  const category = input.category?.trim().slice(0, 60) || null;
  let { error } = await admin.from("amc_work_photos").insert(category ? { ...row, category } : row);
  /* Before migration 20261116100000 there is no category column: the photo still goes in. */
  if (category && noCategoryColumn(error)) ({ error } = await admin.from("amc_work_photos").insert(row));
  if (error) {
    await admin.storage.from(AMC_DOCUMENTS_BUCKET).remove([path]);
    throw fail(error);
  }
  return { id };
}

export async function removeWorkPhoto(admin: Admin, owner: { callOutId: string } | { additionalWorkId: string }, photoId: string) {
  const column = "callOutId" in owner ? "call_out_id" : "additional_work_id";
  const ownerId = "callOutId" in owner ? owner.callOutId : owner.additionalWorkId;
  const { data, error } = await admin.from("amc_work_photos").select("id, storage_path").eq("id", photoId).eq(column, ownerId).maybeSingle<Row>();
  if (error) throw fail(error);
  if (!data) throw new ContractError("Photo not found.", 404);
  const { error: delError } = await admin.from("amc_work_photos").delete().eq("id", photoId);
  if (delError) throw fail(delError);
  await admin.storage.from(AMC_DOCUMENTS_BUCKET).remove([String(data.storage_path)]);
  return { ok: true as const };
}

/* ------------------------------------------------------------------ */
/* Allowances on a contract (DEV-409)                                  */
/* ------------------------------------------------------------------ */

export interface AllowanceRow extends AllowanceBalance {
  entitlementId: string;
  serviceLabel: string;
  entitlementType: string;
  nearZero: boolean;
}

export async function contractAllowances(admin: Admin, contractId: string, config: AmcConfig) {
  let contract: CallOutContract;
  try {
    contract = await loadCallOutContract(admin, contractId);
  } catch (error) {
    if (error instanceof ContractError && error.status === 503) return { migrated: false, allowances: [], movements: [] };
    throw error;
  }
  const { data: moves } = await admin
    .from("amc_entitlement_usage")
    .select("id, entitlement_id, kind, quantity, occurred_at, source, notes, reservation_id, corrects_usage_id, call_out_id, created_at, call_out:amc_call_outs!amc_entitlement_usage_call_out_id_fkey(call_out_no)")
    .eq("contract_id", contractId)
    .order("created_at", { ascending: false })
    .limit(300);
  const labels = new Map(contract.entitlements.map((e) => [e.id, e.serviceLabel]));
  return {
    migrated: true,
    allowances: contract.entitlements
      .filter((e) => e.entitlementType !== "informational")
      .map((e): AllowanceRow => {
        const b = allowanceBalance(e);
        return { entitlementId: e.id, serviceLabel: e.serviceLabel, entitlementType: e.entitlementType, ...b, nearZero: nearZero(b, config.allowances.warningRemaining) };
      }),
    movements: ((moves ?? []) as unknown as Row[]).map((m) => ({
      id: String(m.id),
      serviceLabel: labels.get(String(m.entitlement_id)) ?? "",
      kind: String(m.kind),
      quantity: Number(m.quantity),
      occurredAt: String(m.occurred_at),
      source: String(m.source),
      notes: str(m.notes),
      callOutNo: str(one(m.call_out)?.call_out_no),
      createdAt: String(m.created_at),
    })),
  };
}

/* ------------------------------------------------------------------ */
/* The sweep (job "call_outs")                                         */
/* ------------------------------------------------------------------ */

/** SLA at risk or missed on a call out not yet attended (BRD 6.2): the owner and the supervisors hear once. */
export async function runCallOutSweep(admin: Admin, config: AmcConfig, now = new Date()) {
  const result = { atRisk: 0, missed: 0, skipped: null as string | null };
  const { data, error } = await admin
    .from("amc_call_outs")
    .select(CALL_OUT_COLUMNS)
    .in("status", ["logged", "scheduled"])
    .is("attended_at", null)
    .is("sla_at_risk_notified_at", null)
    .limit(300);
  if (error) {
    if (notMigrated(error)) return { ...result, skipped: "not migrated" };
    throw new Error(error.message);
  }
  const supervisors = callOutSupervisors(config);
  for (const row of (data ?? []) as unknown as Row[]) {
    const c = mapCallOut(row, config, now);
    if (c.slaState !== "at_risk" && c.slaState !== "missed") continue;
    const { data: claimed } = await admin
      .from("amc_call_outs")
      .update({ sla_at_risk_notified_at: now.toISOString(), ...(c.slaState === "missed" ? { sla_met: false } : {}) })
      .eq("id", c.id)
      .is("sla_at_risk_notified_at", null)
      .select("id");
    if (!claimed?.length) continue;
    const due = slaDueAt(c)!;
    if (supervisors.length) {
      const { data: link } = await admin.from("amc_todos").select("todo_id").eq("dedupe_key", `call_out:${c.id}`).maybeSingle<Row>();
      if (link?.todo_id) {
        await admin
          .from("todo_assignees")
          .upsert(supervisors.map((userId) => ({ todo_id: String(link.todo_id), user_id: userId })), { onConflict: "todo_id,user_id", ignoreDuplicates: true });
      }
    }
    await notifyUsers(admin, {
      event: "call_out_sla_at_risk",
      userIds: [c.ownerId, ...supervisors].filter((v): v is string => Boolean(v)),
      title: `${c.slaState === "missed" ? "SLA missed" : "SLA at risk"}: call out ${c.callOutNo} (${CALL_OUT_PRIORITY_LABELS[c.priority]})`,
      body: `${c.customerName}, ${c.propertyLabel}: attend by ${new Date(due).toLocaleString("en-GB", { timeZone: "Asia/Dubai" })}.`,
      link: `/extensions/amc-contracts/visits/${c.id}`,
      entityType: "call_out",
      entityId: c.id,
      contractId: c.contractId,
      dedupeKey: `call_out_sla_at_risk:${c.id}`,
    });
    if (c.slaState === "missed") result.missed += 1;
    else result.atRisk += 1;
  }
  return result;
}
