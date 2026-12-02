import type { SupabaseClient } from "@supabase/supabase-js";

import {
  estimateFsmState,
  fsmEventDetail,
  fsmEventLabel,
  fsmEventOutcome,
  jobFsmState,
  jobIsDone,
  type EstimateFsmState,
  type FsmEventOutcome,
  type JobFsmState,
} from "@/lib/amc/fsm-overview";
import { portalJobPath, type AmcJobKind } from "@/lib/amc/fsm-work-order";
import { amcFsmEstimatesEnabled, syncProposalEstimateStatus } from "@/lib/server/amc/fsm-proposal-estimate";
import { amcFsmJobsEnabled, syncAmcJobBooking, syncAmcJobToFsm, TABLE } from "@/lib/server/amc/fsm-work-orders";
import { quotationFsmWrites } from "@/lib/server/amc/quotations";
import { hasColumn } from "@/lib/server/snagging/columns";
import { fsmClientsReady, fsmClientWritesReady } from "@/lib/server/snagging/fsm-clients";
import { fsmFetch, getFsmAccessToken, zohoFsmMode } from "@/lib/server/zoho/fsm-client";

/*
  AMC -> FSM mapping (2 Dec 2026): what the portal has sent to Zoho FSM,
  what FSM refused, and the switches that decide what is sent. Reads the
  portal's own records only: opening the page never calls FSM. The rules
  for each row's state are in lib/amc/fsm-overview.ts.
*/

type Admin = SupabaseClient;
type Row = Record<string, unknown>;
type Actor = { id: string | null; label: string | null };

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.map(String).filter(Boolean) : []);
const LIMIT = 2000;

export interface FsmSwitch {
  key: string;
  label: string;
  on: boolean;
  value: string;
  detail: string;
}

export interface FsmSetupStep {
  id: string;
  label: string;
  done: boolean;
  detail: string;
}

export interface FsmSetting {
  key: string;
  label: string;
  value: string | null;
  fallback: string;
}

export interface FsmJobRow {
  kind: AmcJobKind;
  id: string;
  ref: string;
  contractId: string | null;
  contractNumber: string | null;
  client: string | null;
  status: string;
  start: string | null;
  crew: number;
  workOrder: string | null;
  appointment: string | null;
  syncedAt: string | null;
  completedAt: string | null;
  state: JobFsmState;
  reason: string;
  href: string;
}

export interface FsmEstimateRow {
  type: "proposal" | "call_out" | "additional_work";
  /** The proposal (submission) or quotation. */
  id: string;
  /** The call out or additional work a quotation is for. */
  entityId: string | null;
  number: string;
  portalNumber: string | null;
  client: string | null;
  status: string;
  estimateNumber: string | null;
  version: number | null;
  fsmStatus: string | null;
  syncedAt: string | null;
  error: string | null;
  state: EstimateFsmState;
  href: string;
}

export interface FsmContractRow {
  id: string;
  number: string;
  client: string | null;
  status: string;
  fsmContactId: string | null;
  fsmContactName: string | null;
  /** Why the client is not in FSM, from the last try. */
  clientProblem: string | null;
  /** FSM refused it (not just switched off, or no client in the portal). */
  clientFailed: boolean;
  slot: { outcome: FsmEventOutcome; detail: string | null; at: string } | null;
  href: string;
}

export interface FsmActivityRow {
  id: string;
  at: string;
  eventType: string;
  label: string;
  outcome: FsmEventOutcome;
  detail: string | null;
  actor: string | null;
  record: string | null;
  href: string | null;
}

export interface FsmOverview {
  mode: "on" | "read" | "off";
  switches: FsmSwitch[];
  setup: FsmSetupStep[];
  settings: FsmSetting[];
  jobsMigrated: boolean;
  estimatesMigrated: boolean;
  jobs: FsmJobRow[];
  estimates: FsmEstimateRow[];
  contracts: FsmContractRow[];
  activity: FsmActivityRow[];
  services: { total: number; mapped: number } | null;
}

const JOB_COLUMNS: Record<AmcJobKind, string> = {
  ppm: "id, contract_id, visit_no, status, scheduled_start, scheduled_end, target_date, technician_ids, lead_technician_id",
  call_out: "id, contract_id, call_out_no, status, scheduled_start, scheduled_end, reported_at, technician_ids, lead_technician_id",
  additional_work: "id, contract_id, work_no, status, scheduled_start, scheduled_end, technician_ids, lead_technician_id",
};
const FSM_JOB_COLUMNS = "fsm_work_order_id, fsm_work_order_name, fsm_appointment_id, fsm_appointment_name, fsm_schedule_key, fsm_completed_at, fsm_synced_at, fsm_sync_error";
const ESTIMATE_COLUMNS = "portal_number, fsm_estimate_id, fsm_estimate_number, fsm_estimate_version, fsm_estimate_status, fsm_estimate_synced_at, fsm_estimate_error";

const contractHref = (id: string) => `/extensions/amc-contracts/${encodeURIComponent(id)}`;
const proposalHref = (id: string) => `/extensions/amc/${encodeURIComponent(id)}`;

function jobRef(kind: AmcJobKind, r: Row, contractNumber: string | null): string {
  if (kind === "ppm") return `V${r.visit_no ?? "?"}${contractNumber ? ` of ${contractNumber}` : ""}`;
  return str(kind === "call_out" ? r.call_out_no : r.work_no) ?? (kind === "call_out" ? "Call out" : "Additional work");
}

/* ------------------------------------------------------------------ */
/* Switches and setup                                                  */
/* ------------------------------------------------------------------ */

async function switchesAndSetup(admin: Admin) {
  const mode = zohoFsmMode();
  const [mappingTable, quotationsTable, jobsMigrated, estimatesMigrated, clientsReady, clientWrites, quoteWrites, token] = await Promise.all([
    hasColumn(admin, "amc_fsm_service_mappings", "fsm_service_id"),
    hasColumn(admin, "amc_quotations", "fsm_estimate_id"),
    hasColumn(admin, "amc_visits", "fsm_schedule_key"),
    hasColumn(admin, "amc_submissions", "fsm_estimate_id"),
    fsmClientsReady(admin).catch(() => false),
    fsmClientWritesReady(admin).catch(() => false),
    quotationFsmWrites(admin).catch(() => false),
    /* Only whether a token is stored; the token itself never leaves the server. */
    admin
      .from("settings")
      .select("id", { count: "exact", head: true })
      .eq("id", 1)
      .not("oauth_access_token", "is", null)
      .then((r) => (r.count ?? 0) > 0, () => false),
  ]);
  const jobs = amcFsmJobsEnabled();
  const estimates = amcFsmEstimatesEnabled();
  const env = (key: string) => (process.env[key] ?? "").trim();

  const switches: FsmSwitch[] = [
    {
      key: "ZOHO_FSM",
      label: "Zoho FSM",
      on: mode === "on",
      value: mode === "on" ? "On" : mode === "read" ? "Read only" : "Off",
      detail:
        mode === "on"
          ? "The portal reads FSM and sends changes to it."
          : mode === "read"
            ? "FSM is read, but nothing is created or changed there (ZOHO_FSM=read)."
            : "No call is made to FSM at all (ZOHO_FSM=off).",
    },
    {
      key: "connection",
      label: "FSM connection",
      on: token && mode !== "off",
      value: token ? "Connected" : "Not connected",
      detail: token ? "A Zoho sign-in is stored. Use Test connection to check FSM answers." : "No Zoho sign-in is stored: connect Zoho in Settings.",
    },
    {
      key: "clients",
      label: "Clients and contracts",
      on: clientWrites,
      value: clientWrites ? "Sent" : clientsReady ? "Read only" : "Off",
      detail: "New clients and addresses go to FSM, and each signed contract is written into a Contract 1-5 slot on its FSM client.",
    },
    {
      key: "AMC_FSM_JOBS",
      label: "Jobs (work orders)",
      on: jobs && clientWrites,
      value: jobs ? (clientWrites ? "On" : "On, but FSM takes no changes") : "Off",
      detail: "Scheduled visits, call outs and additional work get a work order and an appointment for the crew, kept in step and completed on close (AMC_FSM_JOBS=on).",
    },
    {
      key: "AMC_FSM_ESTIMATES",
      label: "Proposal numbers (estimates)",
      on: estimates && clientWrites,
      value: estimates ? (clientWrites ? "On" : "On, but FSM takes no changes") : "Off",
      detail: "A proposal's first share creates its FSM estimate and takes the estimate's number; the client's answer moves its status (AMC_FSM_ESTIMATES=on).",
    },
    {
      key: "quotations",
      label: "Call out and additional work quotations",
      on: quoteWrites,
      value: quoteWrites ? "Sent" : "Off",
      detail: "A generated quotation is created as an FSM estimate and takes its number.",
    },
  ];

  const setup: FsmSetupStep[] = [
    { id: "20261006120000", label: "FSM service mapping", done: mappingTable, detail: "Links each AMC service to an FSM service." },
    { id: "20261127100000", label: "Quotations", done: quotationsTable, detail: "Call out and additional work quotations, with their FSM estimate." },
    { id: "20261201100000", label: "Job work orders", done: jobsMigrated, detail: "Each job's FSM work order, appointment, last send and error." },
    { id: "20261202100000", label: "Proposal estimates", done: estimatesMigrated, detail: "Each proposal's FSM estimate, version, status and error." },
  ];

  const settings: FsmSetting[] = [
    { key: "AMC_FSM_PPM_SERVICE_ID", label: "Service for PPM visits", value: env("AMC_FSM_PPM_SERVICE_ID") || null, fallback: "The mapped service, else FSM's AMC PPM service" },
    { key: "AMC_FSM_CALL_OUT_SERVICE_ID", label: "Service for call outs", value: env("AMC_FSM_CALL_OUT_SERVICE_ID") || null, fallback: "The mapped service, else FSM's call out service" },
    { key: "AMC_FSM_CONTRACT_SERVICE_ID", label: "Service on proposal estimates", value: env("AMC_FSM_CONTRACT_SERVICE_ID") || null, fallback: "FSM's AMC Planned Preventive Maintenance service" },
    { key: "AMC_FSM_QUOTE_SERVICE_ID", label: "Service on quotations", value: env("AMC_FSM_QUOTE_SERVICE_ID") || null, fallback: "The mapped service of the work" },
    { key: "AMC_FSM_SERVICE_RESOURCE_ID", label: "Fallback technician", value: env("AMC_FSM_SERVICE_RESOURCE_ID") || null, fallback: "None: a crew member not in FSM is left off" },
  ];

  return { mode, switches, setup, settings, jobsMigrated, estimatesMigrated, mappingTable, quotationsTable };
}

/* ------------------------------------------------------------------ */
/* The page                                                            */
/* ------------------------------------------------------------------ */

export async function fsmOverview(admin: Admin): Promise<FsmOverview> {
  const base = await switchesAndSetup(admin);

  const [contractsRes, submissionsRes, quotationsRes, eventsRes, mappingRes, ...jobRes] = await Promise.all([
    admin
      .from("amc_contracts")
      .select("id, contract_number, proposal_number, status, customer_name, fsm_contact_id, fsm_contact_name, submission_id")
      .order("created_at", { ascending: false })
      .limit(LIMIT),
    admin
      .from("amc_submissions")
      .select(`id, proposal_number, status, customer, proposal_sent_at, current_version, updated_at${base.estimatesMigrated ? `, ${ESTIMATE_COLUMNS}` : ""}`)
      .order("updated_at", { ascending: false })
      .limit(LIMIT),
    base.quotationsTable
      ? admin
          .from("amc_quotations")
          .select("id, quote_number, entity_type, entity_id, contract_id, status, client_snapshot, fsm_estimate_id, fsm_estimate_number, fsm_status, fsm_synced_at, fsm_error, created_at")
          .order("created_at", { ascending: false })
          .limit(LIMIT)
      : Promise.resolve({ data: [] as Row[], error: null }),
    admin
      .from("amc_audit_events")
      .select("id, entity_type, entity_id, event_type, actor_label, origin, payload, created_at")
      .or("event_type.like.fsm_%,event_type.like.proposal_fsm_%")
      .order("created_at", { ascending: false })
      .limit(500),
    base.mappingTable ? admin.from("amc_fsm_service_mappings").select("amc_service_id, active") : Promise.resolve({ data: null, error: null }),
    ...(["ppm", "call_out", "additional_work"] as const).map((kind) =>
      admin
        .from(TABLE[kind])
        .select(`${JOB_COLUMNS[kind]}${base.jobsMigrated ? `, ${FSM_JOB_COLUMNS}` : ""}`)
        .order("created_at", { ascending: false })
        .limit(LIMIT),
    ),
  ]);
  for (const r of [contractsRes, submissionsRes, quotationsRes, ...jobRes]) if (r.error) throw new Error(r.error.message);

  const contractRows = (contractsRes.data ?? []) as unknown as Row[];
  const contractById = new Map(contractRows.map((c) => [String(c.id), c]));
  const contractNumber = (id: unknown) => {
    const c = contractById.get(String(id));
    return c ? (str(c.contract_number) ?? str(c.proposal_number)) : null;
  };

  /* Jobs */
  const jobs: FsmJobRow[] = [];
  const now = Date.now();
  (["ppm", "call_out", "additional_work"] as const).forEach((kind, index) => {
    for (const r of (jobRes[index].data ?? []) as unknown as Row[]) {
      const number = contractNumber(r.contract_id);
      const status = String(r.status ?? "");
      const facts = {
        kind,
        status,
        start: str(r.scheduled_start),
        end: str(r.scheduled_end),
        technicianIds: strings(r.technician_ids),
        leadTechnicianId: str(r.lead_technician_id),
        workOrderId: str(r.fsm_work_order_id),
        appointmentId: str(r.fsm_appointment_id),
        scheduleKey: str(r.fsm_schedule_key),
        completedAt: str(r.fsm_completed_at),
        error: str(r.fsm_sync_error),
      };
      const judged = base.jobsMigrated
        ? jobFsmState(facts, now)
        : { state: "not_sent" as const, reason: "Jobs are not sent to FSM on this database yet (migration 20261201100000)." };
      jobs.push({
        kind,
        id: String(r.id),
        ref: jobRef(kind, r, number),
        contractId: str(r.contract_id),
        contractNumber: number,
        client: str(contractById.get(String(r.contract_id))?.customer_name),
        status,
        start: str(r.scheduled_start) ?? str(r.target_date) ?? str(r.reported_at),
        crew: strings(r.technician_ids).length,
        workOrder: str(r.fsm_work_order_name) ?? str(r.fsm_work_order_id),
        appointment: str(r.fsm_appointment_name) ?? str(r.fsm_appointment_id),
        syncedAt: str(r.fsm_synced_at),
        completedAt: str(r.fsm_completed_at),
        state: judged.state,
        reason: judged.reason,
        href: portalJobPath(kind, String(r.id)),
      });
    }
  });
  /* The ones to look at first, then the newest. */
  const ORDER: Record<JobFsmState, number> = { error: 0, needs_send: 1, booked: 2, in_progress: 3, completed: 4, not_sent: 5, cancelled: 6 };
  jobs.sort((a, b) => ORDER[a.state] - ORDER[b.state] || (b.start ?? "").localeCompare(a.start ?? ""));

  /* Estimates: proposals shared with the client (only those reach FSM), and quotations. */
  const estimates: FsmEstimateRow[] = [];
  for (const s of (submissionsRes.data ?? []) as unknown as Row[]) {
    const estimateId = str(s.fsm_estimate_id);
    const error = str(s.fsm_estimate_error);
    if (!str(s.proposal_sent_at) && !estimateId && !error) continue;
    const customer = (s.customer ?? {}) as Row;
    estimates.push({
      type: "proposal",
      id: String(s.id),
      entityId: null,
      number: str(s.proposal_number) ?? str(customer.proposalNumber) ?? "Proposal",
      portalNumber: str(s.portal_number),
      client: str(customer.customerName),
      status: String(s.status ?? ""),
      estimateNumber: str(s.fsm_estimate_number),
      version: typeof s.fsm_estimate_version === "number" ? s.fsm_estimate_version : null,
      fsmStatus: str(s.fsm_estimate_status),
      syncedAt: str(s.fsm_estimate_synced_at),
      error,
      state: estimateFsmState({ estimateId, error }),
      href: proposalHref(String(s.id)),
    });
  }
  for (const q of (quotationsRes.data ?? []) as unknown as Row[]) {
    const estimateId = str(q.fsm_estimate_id);
    const error = str(q.fsm_error);
    if (q.status === "void" && !estimateId) continue;
    const kind = q.entity_type === "call_out" ? "call_out" : "additional_work";
    const snap = (q.client_snapshot ?? {}) as Row;
    estimates.push({
      type: kind,
      id: String(q.id),
      entityId: str(q.entity_id),
      number: str(q.quote_number) ?? "Quotation",
      portalNumber: null,
      client: str(snap.client_name) ?? str(contractById.get(String(q.contract_id))?.customer_name),
      status: String(q.status ?? ""),
      estimateNumber: str(q.fsm_estimate_number),
      version: null,
      fsmStatus: str(q.fsm_status),
      syncedAt: str(q.fsm_synced_at),
      error,
      state: estimateFsmState({ estimateId, error }),
      href: q.entity_id ? portalJobPath(kind, String(q.entity_id)).replace("tab=job_sheet", "tab=services") : "",
    });
  }
  estimates.sort((a, b) => (a.state === "error" ? 0 : 1) - (b.state === "error" ? 0 : 1));

  /* Contracts, with the last try at their client and their slot. */
  const events = (eventsRes.data ?? []) as unknown as Row[];
  const lastEvent = new Map<string, Row>();
  for (const e of events) {
    if (e.entity_type !== "contract") continue;
    const key = `${e.entity_id}:${e.event_type}`;
    if (!lastEvent.has(key)) lastEvent.set(key, e);
  }
  const contracts: FsmContractRow[] = contractRows.map((c) => {
    const id = String(c.id);
    const client = lastEvent.get(`${id}:fsm_client_on_signing`);
    const slot = lastEvent.get(`${id}:fsm_contract_slot`);
    const payload = (e: Row | undefined) => (e?.payload ?? null) as Row | null;
    return {
      id,
      number: str(c.contract_number) ?? str(c.proposal_number) ?? "Contract",
      client: str(c.customer_name),
      status: String(c.status ?? ""),
      fsmContactId: str(c.fsm_contact_id),
      fsmContactName: str(c.fsm_contact_name),
      clientProblem: !str(c.fsm_contact_id) && client && fsmEventOutcome("fsm_client_on_signing", payload(client)) !== "done" ? str(payload(client)?.message) : null,
      clientFailed: !str(c.fsm_contact_id) && Boolean(client) && fsmEventOutcome("fsm_client_on_signing", payload(client)) === "failed",
      slot: slot
        ? { outcome: fsmEventOutcome("fsm_contract_slot", payload(slot)), detail: fsmEventDetail("fsm_contract_slot", payload(slot)), at: String(slot.created_at) }
        : null,
      href: contractHref(id),
    };
  });

  /* The history: each event with the record it is about. */
  const refs = new Map<string, { label: string; href: string | null }>();
  for (const c of contracts) refs.set(`contract:${c.id}`, { label: c.number, href: c.href });
  for (const e of estimates) if (e.type === "proposal") refs.set(`submission:${e.id}`, { label: e.number, href: e.href });
  for (const j of jobs) refs.set(`${j.kind === "ppm" ? "visit" : j.kind}:${j.id}`, { label: j.ref, href: j.href });
  const activity: FsmActivityRow[] = events.map((e) => {
    const eventType = String(e.event_type);
    const payload = (e.payload ?? null) as Row | null;
    const ref = refs.get(`${e.entity_type}:${e.entity_id}`);
    return {
      id: String(e.id),
      at: String(e.created_at),
      eventType,
      label: fsmEventLabel(eventType),
      outcome: fsmEventOutcome(eventType, payload),
      detail: fsmEventDetail(eventType, payload),
      actor: str(e.actor_label) ?? (e.origin === "system" ? "System" : null),
      record: ref?.label ?? (e.entity_type === "config" ? "Service mapping" : str(payload?.amcServiceId)),
      href: ref?.href ?? null,
    };
  });

  const mapping = (mappingRes.data ?? null) as Row[] | null;
  return {
    mode: base.mode,
    switches: base.switches,
    setup: base.setup,
    settings: base.settings,
    jobsMigrated: base.jobsMigrated,
    estimatesMigrated: base.estimatesMigrated,
    jobs,
    estimates,
    contracts,
    activity,
    services: mapping ? { total: mapping.length, mapped: mapping.filter((m) => m.active).length } : null,
  };
}

/* ------------------------------------------------------------------ */
/* Sync options                                                        */
/* ------------------------------------------------------------------ */

/** One read from FSM, to show it answers. Never writes. */
export async function testFsmConnection(admin: Admin): Promise<{ ok: boolean; message: string; ms: number }> {
  const started = Date.now();
  try {
    const token = await getFsmAccessToken(admin);
    const res = await fsmFetch(token, "/Service_And_Parts?page=1&per_page=1");
    const ms = Date.now() - started;
    if (res.ok || res.status === 204) return { ok: true, message: `Zoho FSM answered in ${ms} ms.`, ms };
    return { ok: false, message: `Zoho FSM answered ${res.status}.`, ms };
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : "Zoho FSM did not answer.", ms: Date.now() - started };
  }
}

/** The proposal's estimate moved to where the proposal is (sent, approved, rejected). */
export async function resyncProposalEstimate(admin: Admin, submissionId: string): Promise<{ ok: boolean; message: string }> {
  const result = await syncProposalEstimateStatus(admin, submissionId);
  if (!result.ok && result.message === "off") return { ok: false, message: "Proposal estimates are switched off (AMC_FSM_ESTIMATES), or FSM takes no changes." };
  return result;
}

export const RESEND_LIMIT = 25;

/**
 * Every job FSM refused or that is out of step, sent again (up to 25 at a
 * time, one after another): a closed job is completed, any other is
 * booked, moved or cancelled as its schedule stands.
 */
export async function resendJobs(admin: Admin, actor: Actor): Promise<{ sent: number; failed: number; left: number; problems: string[] }> {
  const overview = await fsmOverview(admin);
  const due = overview.jobs.filter((j) => j.state === "error" || j.state === "needs_send");
  const batch = due.slice(0, RESEND_LIMIT);
  let sent = 0;
  const problems: string[] = [];
  for (const job of batch) {
    const result = jobIsDone(job.kind, job.status)
      ? await syncAmcJobToFsm(admin, job.kind, job.id, actor)
      : await syncAmcJobBooking(admin, job.kind, job.id, actor, { force: true });
    if (result.ok) sent += 1;
    else {
      problems.push(`${job.ref}: ${result.message}`);
      /* Switched off or not set up: every other job would answer the same. */
      if (result.state === "off" || result.state === "not_migrated") break;
    }
  }
  return { sent, failed: problems.length, left: Math.max(0, due.length - batch.length), problems: problems.slice(0, 10) };
}
