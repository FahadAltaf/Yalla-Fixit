import { executeRESTBackend } from "@/lib/rest-server";
import type { MoveEntriesInput, MoveEntryResult } from "@/lib/scheduling/move-entries";

export type ScheduleEntryType = "existing_appointment" | "new_appointment" | "free_text";
export type ShiftType = "day" | "night";

export interface ScheduleEntryAssignment {
  id: string;
  technician_fsm_id: string;
  technician_reference?: { display_name: string } | null;
}

export interface ScheduleEntry {
  id: string;
  schedule_version_id: string;
  entry_type: ScheduleEntryType;
  shift: ShiftType;
  operating_date: string;
  start_at: string;
  end_at: string;
  fsm_work_order_id: string | null;
  fsm_appointment_id: string | null;
  // Human-readable FSM labels (WO2361 / AP1043) -- what the grid shows.
  fsm_work_order_name: string | null;
  fsm_appointment_name: string | null;
  fsm_last_modified_marker: string | null;
  fsm_appointment_type: string | null;
  fsm_schedule_type: "Time-bound" | "All Day" | null;
  fsm_service_line_item_ids: string[] | null;
  fsm_service_task_line_item_ids: string[] | null;
  // FR-15 (appointments): a copy to a later day. Until approval creates it,
  // fsm_work_order_id is the SOURCE work order; afterwards it is the new one
  // and fsm_created_work_order_* carry the same ids.
  fsm_create_work_order?: boolean | null;
  fsm_copy_source_work_order_id?: string | null;
  fsm_copy_source_work_order_name?: string | null;
  fsm_copy_source_appointment_id?: string | null;
  fsm_copy_source_appointment_name?: string | null;
  fsm_created_work_order_id?: string | null;
  fsm_created_work_order_name?: string | null;
  fsm_copy_price?: number | string | null;
  fsm_copy_currency?: string | null;
  fsm_copy_source_line_ids?: string[] | null;
  fsm_work_order_create_started_at?: string | null;
  last_sync_error: string | null;
  last_synced_at: string | null;
  title: string | null;
  client_name: string | null;
  contact_name: string | null;
  address: string | null;
  notes: string | null;
  origin: "portal" | "fsm" | "system";
  sync_status: "not_ready" | "ready" | "syncing" | "synced" | "failed";
  // Raw Zoho FSM job status, refreshed by reconcile. Drives the display
  // board's colour coding; NULL until FSM has been read for this entry.
  fsm_status: string | null;
  fsm_status_checked_at: string | null;
  created_by?: string | null;
  updated_by?: string | null;
  created_by_user?: { full_name: string | null; email: string } | { full_name: string | null; email: string }[] | null;
  updated_by_user?: { full_name: string | null; email: string } | { full_name: string | null; email: string }[] | null;
  schedule_entry_assignments?: ScheduleEntryAssignment[];
  // DEV-489 (25 Nov 2026): an AMC visit, call out or additional work shown on
  // the board. Changed in AMC; read only here; never sent to FSM.
  amc_kind?: "ppm" | "call_out" | "additional_work" | null;
  amc_record_id?: string | null;
  amc_contract_id?: string | null;
  amc_visit_type?: string | null;
  amc_ref?: string | null;
  /* DEV-393: the day it was first planned for, once moved to another day. */
  original_operating_date?: string | null;
  // Set by the day route on a job that belongs to an EARLIER day and is still
  // running on the day being shown. It is drawn, but edited on its own day.
  carried_over?: boolean;
}

export type ScheduleVersionStatus =
  | "draft"
  | "pending_approval"
  | "rejected"
  | "approved_syncing"
  | "published"
  | "sync_failed"
  | "partially_synced"
  | "draft_revision";

export interface ScheduleVersion {
  id: string;
  schedule_date: string;
  version_number: number;
  status: ScheduleVersionStatus;
  parent_version_id: string | null;
  is_current: boolean;
  submitted_at: string | null;
  decided_at: string | null;
  decision: "approved" | "rejected" | null;
  decision_comment: string | null;
  published_at: string | null;
  // When this day was last re-read from Zoho FSM.
  fsm_imported_at?: string | null;
}

// FR-4: what the pull from FSM did for a date, including why appointments
// were left out.
export interface FsmImportSummary {
  imported: number;
  // Entries taken off the day's list because they are not on that day.
  movedOff?: number;
  skipped: number;
  scanned: number;
  reasons: {
    alreadyOnBoard: number;
    cancelled: number;
    noWorkOrder: number;
    noTimes: number;
    noKnownTechnician: number;
    /* AMC jobs' own appointments, shown as their AMC entries. Absent from an older server. */
    amcJob?: number;
  };
  unknownResourceIds?: string[];
  // Appointments FSM has for the date that the board has no row for.
  unplaced?: FsmUnplacedAppointment[];
  error?: string;
}

// An appointment booked in FSM for the date that cannot be drawn, because
// nobody is assigned to it yet or nobody on it is in the technician list.
export interface FsmUnplacedAppointment {
  id: string;
  name: string | null;
  workOrderId: string | null;
  workOrderName: string | null;
  status: string | null;
  startAt: string | null;
  endAt: string | null;
  reason: "no_technician" | "not_in_technician_list";
  // Who FSM has on it, when they are not in the portal's technician list.
  technicians: string[];
}

export interface CopyDayResult {
  date: string;
  status: "copied" | "skipped" | "needs_confirmation";
  reason?: string;
  entryId?: string;
  droppedTechnicians?: string[];
  dayCreated?: boolean;
}

// FR-15 (appointments): what a copy of an appointment contains and costs,
// shown before the person confirms. One new work order per copied day.
export interface CopyPriceQuote {
  workOrderName: string | null;
  appointmentName: string | null;
  summary: string | null;
  currency: string;
  lines: { code: string; service: string | null; quantity: number; amount: number; lineAmount: number }[];
  // Parts tied to those lines; copied and priced too.
  parts: { code: string; service: string | null; quantity: number; amount: number; lineAmount: number }[];
  subtotal: number;
  total: number;
  // The source lines are free in FSM, so one copy could stay on the same
  // work order instead of a new one.
  linesFree: boolean;
}

export type CopyMode = "new_work_order" | "same_work_order";

export interface DayScheduleResponse {
  version: ScheduleVersion | null;
  entries: ScheduleEntry[];
  // Jobs from earlier days that are still running on this one.
  carriedOver?: ScheduleEntry[];
  // FSM appointments for this date that have no row to sit on.
  unplaced?: FsmUnplacedAppointment[];
  // FR-13: the technician row order the team arranged for this day, top to
  // bottom, or null when they have not arranged one.
  boardOrder?: string[] | null;
  // FR-4: how many appointments were just pulled in from FSM, if any.
  imported?: number;
  fsmImport?: FsmImportSummary | null;
  // True the first time a day is pulled; later pulls stay quiet unless they add something.
  fsmFirstPull?: boolean;
  // True when FSM is being re-read after this response; the board reloads soon after.
  fsmRefreshing?: boolean;
}

export interface CreateEntryInput {
  scheduleVersionId: string;
  entryType: ScheduleEntryType;
  shift: ShiftType;
  operatingDate: string;
  startAt: string;
  endAt: string;
  technicianFsmIds: string[];
  title?: string | null;
  fsmWorkOrderId?: string;
  fsmAppointmentId?: string;
  fsmWorkOrderName?: string | null;
  fsmAppointmentName?: string | null;
  // new_appointment only: which lines it covers, its Type, Time-bound/All Day.
  serviceLineItemIds?: string[];
  serviceTaskLineItemIds?: string[];
  appointmentType?: string;
  scheduleType?: "Time-bound" | "All Day";
  clientName?: string | null;
  contactName?: string | null;
  address?: string | null;
  notes?: string | null;
}

export interface UpdateEntryInput {
  id: string;
  shift?: ShiftType;
  startAt?: string;
  endAt?: string;
  technicianFsmIds?: string[];
  title?: string | null;
  notes?: string | null;
  // new_appointment only: the lines the appointment will cover on approval.
  serviceLineItemIds?: string[];
}

export interface SchedulingAccess {
  userId: string;
  isApprover: boolean;
  canEdit: boolean;
}

export interface SchedulingConfig {
  org_timezone: string;
  night_shift_start: string;
  night_shift_end: string;
  day_shift_start: string;
  day_shift_end: string;
}

export const scheduleService = {
  getMe: async (): Promise<SchedulingAccess> => {
    return executeRESTBackend<SchedulingAccess>("/api/scheduling/me", { method: "GET" });
  },

  getConfig: async (): Promise<SchedulingConfig> => {
    return executeRESTBackend<SchedulingConfig>("/api/scheduling/config", { method: "GET" });
  },

  // The hours each shift's grid shows, changed from the board for everyone.
  // Times are "HH:mm"; an end at or before the start runs past midnight.
  updateConfig: async (
    data: Partial<Pick<SchedulingConfig, "night_shift_start" | "night_shift_end" | "day_shift_start" | "day_shift_end">>,
  ): Promise<SchedulingConfig> => {
    return executeRESTBackend<SchedulingConfig>("/api/scheduling/config", {
      method: "PUT",
      body: data as unknown as Record<string, unknown>,
    });
  },

  getDay: async (date: string): Promise<DayScheduleResponse> => {
    return executeRESTBackend<DayScheduleResponse>("/api/scheduling/schedule", {
      method: "GET",
      params: { date },
    });
  },

  addEntry: async (data: CreateEntryInput): Promise<ScheduleEntry> => {
    return executeRESTBackend<ScheduleEntry>("/api/scheduling/schedule/entries", {
      method: "POST",
      body: data as unknown as Record<string, unknown>,
    });
  },

  // FR-15 (notes): copy a free-text entry to later days. Each day answers for
  // itself: copied, skipped (with the reason), or needs confirmation because
  // the same note is already there.
  // For an appointment (FR-15): `quoteOnly` answers with the price and the
  // lines and copies nothing; the real call carries `priceConfirmed`. Each
  // copied day creates a new work order in FSM on approval, unless `mode`
  // is "same_work_order" (one day, lines free in FSM).
  copyEntryToDays: async (input: {
    entryId: string;
    dates: string[];
    confirmDuplicates?: string[];
    mode?: CopyMode;
    quoteOnly?: boolean;
    priceConfirmed?: boolean;
    // The total the person saw and confirmed; the server refuses the copy
    // if FSM now quotes a different figure.
    confirmedTotal?: number;
  }): Promise<{ results: CopyDayResult[]; quote?: CopyPriceQuote }> => {
    return executeRESTBackend<{ results: CopyDayResult[]; quote?: CopyPriceQuote }>("/api/scheduling/schedule/entries/copy", {
      method: "POST",
      body: input as unknown as Record<string, unknown>,
    });
  },

  /* DEV-393: to another day and/or a new crew, one entry or several; AMC work through AMC. */
  moveEntries: async (input: MoveEntriesInput): Promise<{ results: MoveEntryResult[] }> => {
    return executeRESTBackend<{ results: MoveEntryResult[] }>("/api/scheduling/schedule/entries/move", {
      method: "POST",
      body: input as unknown as Record<string, unknown>,
    });
  },

  updateEntry: async (data: UpdateEntryInput): Promise<ScheduleEntry> => {
    return executeRESTBackend<ScheduleEntry>("/api/scheduling/schedule/entries", {
      method: "PUT",
      body: data as unknown as Record<string, unknown>,
    });
  },

  // On a draft this removes the entry; on an approved day it removes an entry
  // FSM refused (approver-only) and returns the recalculated version.
  removeEntry: async (id: string): Promise<{ success: boolean; version: ScheduleVersion | null }> => {
    return executeRESTBackend<{ success: boolean; version: ScheduleVersion | null }>("/api/scheduling/schedule/entries", {
      method: "DELETE",
      params: { id },
    });
  },

  // Removes every entry from an editable draft in one action, so a
  // scheduler can restart a day without deleting entries one by one.
  clearDay: async (scheduleVersionId: string): Promise<{ removed: number }> => {
    return executeRESTBackend<{ removed: number }>("/api/scheduling/schedule/clear", {
      method: "POST",
      body: { scheduleVersionId },
    });
  },

  // E1: route the day to a chosen approver, or skipApproval to publish now.
  listApprovers: async (): Promise<Array<{ id: string; name: string; email: string }>> => {
    return executeRESTBackend("/api/scheduling/approvers", { method: "GET" });
  },

  submit: async (
    scheduleVersionId: string,
    options?: { approverId?: string | null; skipApproval?: boolean },
  ): Promise<{
    version: ScheduleVersion;
    published: boolean;
    results?: Array<{ entryId: string; status: string; error?: string; label?: string }>;
  }> => {
    return executeRESTBackend("/api/scheduling/schedule/submit", {
      method: "POST",
      body: {
        scheduleVersionId,
        approverId: options?.approverId ?? null,
        skipApproval: options?.skipApproval ?? false,
      },
    });
  },

  approve: async (
    scheduleVersionId: string,
    comment?: string,
  ): Promise<{ version: ScheduleVersion; results: Array<{ entryId: string; status: string; error?: string; label?: string }> }> => {
    return executeRESTBackend("/api/scheduling/schedule/approve", {
      method: "POST",
      body: { scheduleVersionId, comment: comment || null },
    });
  },

  reject: async (scheduleVersionId: string, reason: string): Promise<ScheduleVersion> => {
    return executeRESTBackend<ScheduleVersion>("/api/scheduling/schedule/reject", {
      method: "POST",
      body: { scheduleVersionId, reason },
    });
  },

  // #4: turn a rejected day back into an editable draft.
  reopen: async (scheduleVersionId: string): Promise<ScheduleVersion> => {
    return executeRESTBackend<ScheduleVersion>("/api/scheduling/schedule/reopen", {
      method: "POST",
      body: { scheduleVersionId },
    });
  },

  createRevision: async (date: string): Promise<ScheduleVersion> => {
    return executeRESTBackend<ScheduleVersion>("/api/scheduling/schedule/revise", {
      method: "POST",
      body: { date },
    });
  },

  // Adopt any direct Zoho FSM changes into the portal. Pass the operating
  // date to reconcile just that day (what the Refresh button does); omit it
  // to sweep every current version.
  reconcile: async (date?: string): Promise<{ checked: number; changed: number; imported?: number; fsmImport?: FsmImportSummary | null }> => {
    return executeRESTBackend<{ checked: number; changed: number; imported?: number; fsmImport?: FsmImportSummary | null }>("/api/scheduling/reconcile", {
      method: "POST",
      body: date ? { date } : {},
    });
  },

  // AC-006/AC-015: re-attempt FSM sync for entries that failed. Omit entryId
  // to retry every failed entry on the version.
  retrySync: async (
    scheduleVersionId: string,
    entryId?: string,
  ): Promise<{ version: ScheduleVersion; results: Array<{ entryId: string; status: string; error?: string; label?: string }> }> => {
    return executeRESTBackend("/api/scheduling/schedule/retry", {
      method: "POST",
      body: { scheduleVersionId, entryId: entryId ?? null },
    });
  },

  // AC-016: edit a published appointment's time/technicians and push to FSM.
  editPublished: async (data: {
    entryId: string;
    startAt: string;
    endAt: string;
    shift?: ShiftType;
    technicianFsmIds: string[];
  }): Promise<{ synced: boolean }> => {
    return executeRESTBackend("/api/scheduling/schedule/publish-edit", {
      method: "POST",
      body: data as unknown as Record<string, unknown>,
    });
  },

  getHistory: async (date: string): Promise<ScheduleVersion[]> => {
    return executeRESTBackend<ScheduleVersion[]>("/api/scheduling/history", {
      method: "GET",
      params: { date },
    });
  },

  getAudit: async (scheduleVersionId: string): Promise<AuditResponse> => {
    return executeRESTBackend<AuditResponse>("/api/scheduling/audit", {
      method: "GET",
      params: { scheduleVersionId },
    });
  },

  // E6: the appointments of a specific version (read-only, for history).
  getVersionEntries: async (scheduleVersionId: string): Promise<ScheduleEntry[]> => {
    return executeRESTBackend<ScheduleEntry[]>("/api/scheduling/schedule/version-entries", {
      method: "GET",
      params: { scheduleVersionId },
    });
  },
};

// One event stream: portal actions, approval decisions and FSM sync attempts
// all land in schedule_audit_events. Sync events fill status / error_message /
// correlation_id; approval events carry their comment in after_value.
export interface AuditEvent {
  id: string;
  event_type: string;
  actor_id: string | null;
  origin: "portal" | "fsm" | "system";
  affected_entity_type: string | null;
  affected_entity_id: string | null;
  schedule_entry_id: string | null;
  status: string | null;
  error_message: string | null;
  correlation_id: string | null;
  before_value: unknown;
  after_value: unknown;
  created_at: string;
  user_profile?: { full_name: string | null; email: string } | null;
}

export interface AuditResponse {
  events: AuditEvent[];
}
