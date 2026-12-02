"use client";

import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import {
  scheduleService,
  leaveService,
  tagsService,
  rolesService,
  serviceTypesService,
  techniciansService,
  type ScheduleEntry,
  type ScheduleVersion,
  type SchedulingAccess,
  type SchedulingConfig,
  type ShiftType,
  type TechnicianReference,
  type UpdateEntryInput,
  type FsmImportSummary,
  type FsmUnplacedAppointment,
} from "@/modules/scheduling";
import type { LeaveRecord, TechnicianTag, TechnicianRole, TechnicianServiceType } from "@/types/types";
import { orderTechnicians, type SortMode } from "./technician-order";
import { isListedTechnician } from "@/lib/people/pickable";
import { exportSchedulePdf, type PdfBar, type PdfRow, type PdfSection } from "@/lib/scheduling/export-pdf";
import {
  DAY_MINUTES,
  configuredWindows,
  dayLimits,
  entryRange,
  fitGrid,
  homeShift,
  isOnDay,
  minutesFromDayStart,
  placeRange,
  spanPercent,
  type BarPlacement,
  type Bounds,
  type FittedBounds,
  type MinuteRange,
  type ShiftKey,
  type ShiftWindows,
} from "@/lib/scheduling/board-layout";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { PageHeading } from "@/components/dashboard/shared/kaizen";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ConfirmationAlertDialog } from "@/components/ui/confirmation-alert-dialog";
import {
  AlertTriangle,
  ArrowRight,
  Ban,
  ChevronDown,
  ChevronUp,
  ChevronsLeft,
  ChevronsRight,
  CircleCheck,
  Clock,
  Eraser,
  Eye,
  GripVertical,
  Layers,
  ListChecks,
  CalendarArrowUp,
  MoveHorizontal,
  SquarePen,
  Plus,
  Printer,
  History as HistoryIcon,
  RefreshCw,
  SlidersHorizontal,
  UserRound,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { cn } from "@/lib/actions/utils";
import {
  APPOINTMENT_STATE_LABELS,
  APPOINTMENT_STATE_ORDER,
  APPOINTMENT_STATE_STYLES,
  HEADLINE_STATES,
  resolveAppointmentState,
  type AppointmentState,
} from "@/lib/scheduling/appointment-status";
import {
  addDaysToDateString,
  formatZonedDate,
  formatZonedDateTime,
  isoAtZonedMinutes,
  setOrgTimeZone,
  todayInZone,
  zonedTimeToUtc,
} from "@/lib/scheduling/org-time";
import ScheduleBoardSkeleton from "./board-skeleton";
import DateNav from "./date-nav";
import TechnicianPicker from "./technician-picker";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import AddEntryDialog from "./add-entry-dialog";
import SubmitDialog from "./submit-dialog";
import EntryDetailDialog from "./entry-detail-dialog";
import MoveEntriesDialog from "./move-entries-dialog";
import { LogCallOutDialog, type CallOutBooking } from "@/components/dashboard/extensions/amc-contracts/log-call-out-dialog";
import { amcEntryHref } from "@/lib/scheduling/amc-entries";
import { movedFrom } from "@/lib/scheduling/move-entries";
import { fsmRecordUrl } from "./shift-utils";
import RejectDialog from "./reject-dialog";
import HistoryDialog from "./history-dialog";
import TimeSelect, { formatTimeAmPm, TIME_STEP_MINUTES } from "@/components/ui/time-select";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Hint } from "@/components/ui/hint";

type Props = {
  technicians: TechnicianReference[];
};

// Dates and times are handled in the ORG's timezone (settings.org_timezone),
// never the browser's: a scheduler whose laptop is set to another zone must
// still read and write Gulf times. See lib/scheduling/org-time.ts.
function todayIso() {
  return todayInZone();
}

function addDaysIso(dateStr: string, delta: number) {
  return addDaysToDateString(dateStr, delta);
}

function minutesToHhmm(minutes: number) {
  // A slot that ends exactly at midnight is expressed as 23:59 rather than
  // wrapping to 00:00, which would read as an end before its own start.
  const clamped = minutes >= 1440 ? 1439 : minutes;
  const wrapped = ((clamped % 1440) + 1440) % 1440;
  return `${String(Math.floor(wrapped / 60)).padStart(2, "0")}:${String(wrapped % 60).padStart(2, "0")}`;
}

function formatHourLabel(minutes: number) {
  const h = Math.floor(minutes / 60) % 24;
  const ampm = h < 12 ? "AM" : "PM";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12} ${ampm}`;
}

// A clock time for minutes counted from the board's midnight. A value below
// 0 or past 1440 is on the day before or after, and says so -- "4:00 AM next
// day" -- rather than wrapping round to look like this morning.
function clockLabel(minutes: number) {
  if (minutes === DAY_MINUTES) return "midnight";
  const dayOffset = Math.floor(minutes / DAY_MINUTES);
  const ofDay = minutes - dayOffset * DAY_MINUTES;
  const clock = formatTimeAmPm(
    `${String(Math.floor(ofDay / 60)).padStart(2, "0")}:${String(ofDay % 60).padStart(2, "0")}`,
  );
  if (dayOffset === 0) return clock;
  if (dayOffset === 1) return `${clock} next day`;
  if (dayOffset === -1) return `${clock} the day before`;
  return dayOffset > 0 ? `${clock} (+${dayOffset} days)` : `${clock} (${dayOffset} days)`;
}

function formatRange(startMin: number, endMin: number) {
  return `${clockLabel(startMin)} – ${clockLabel(endMin)}`;
}

// Whether any of an entry falls on this date. Zoho FSM may have moved it to
// another day since it was listed here.
function onThisDay(entry: ScheduleEntry, date: string, windows: ShiftWindows): boolean {
  if (entry.fsm_schedule_type === "All Day") return !entry.carried_over;
  return isOnDay(entryRange(entry, date), windows);
}

// The jobs a technician's row draws in one grid: every job of theirs that
// day. A technician with no shift set has a row in both grids, and both rows
// show all their jobs, so a job dropped on either row is seen where it was
// dropped. (Splitting their jobs between the grids by time hid an appointment
// added in the Morning grid, 9 Oct 2026.)
function entriesForGrid(
  entries: ScheduleEntry[],
  technicianShift: TechnicianReference["shift"],
  grid: ShiftKey,
  date: string,
  windows: ShiftWindows,
): ScheduleEntry[] {
  void technicianShift;
  void grid;
  return entries.filter((entry) => onThisDay(entry, date, windows));
}

// A leave record overlaps the selected day if it touches any moment of it.
function leaveOverlapsDate(record: LeaveRecord, dateStr: string) {
  if (record.status !== "active") return false;
  const dayStart = zonedTimeToUtc(dateStr, "00:00:00").getTime();
  const dayEnd = zonedTimeToUtc(dateStr, "23:59:59.999").getTime();
  return new Date(record.start_at).getTime() <= dayEnd && new Date(record.end_at).getTime() >= dayStart;
}

function entryOverlapsLeave(entry: ScheduleEntry, record: LeaveRecord) {
  return (
    new Date(entry.start_at).getTime() < new Date(record.end_at).getTime() &&
    new Date(entry.end_at).getTime() > new Date(record.start_at).getTime()
  );
}

// Grid label: the FSM display names (WO2361 / AP1043), never the raw
// record ids — YFI flagged the ids as unreadable on the schedule table.
export function entryLabel(entry: ScheduleEntry) {
  if (entry.entry_type === "free_text") return entry.title || "Untitled";
  const wo = entry.fsm_work_order_name || entry.fsm_work_order_id || "Work Order";
  const ap =
    entry.fsm_appointment_name ||
    (entry.fsm_appointment_id ? "Appointment" : "Pending appointment");
  return `${wo} · ${ap}`;
}

// Turns FSM sync failures into a specific, readable line: which appointment
// failed and Zoho FSM's actual reason — so the scheduler can see the cause,
// not just a count.
function describeSyncFailures(
  results: Array<{ status: string; error?: string; label?: string }>,
  max = 3,
): string {
  const failed = results.filter((r) => r.status === "failed");
  if (failed.length === 0) return "";
  const shown = failed
    .slice(0, max)
    .map((r) => `${r.label || "An entry"} — ${r.error || "Zoho FSM rejected the change"}`);
  const more = failed.length > max ? ` (+${failed.length - max} more)` : "";
  return shown.join("; ") + more;
}

// Sub-100% steps let a whole shift be seen at once (YFI v1.5); 100% is the
// default and the neutral reference.
const ZOOM_STEPS = [0.5, 0.65, 0.8, 1, 1.25, 1.5, 2, 2.5, 3];
const ZOOM_DEFAULT_INDEX = ZOOM_STEPS.indexOf(1);
const ZOOM_STORAGE_KEY = "yfi.scheduling.zoom";

// E3: which row fields are shown. Default = the "simple" view (name + address).
type FieldVis = { tags: boolean; roles: boolean; ids: boolean; address: boolean };
const FIELD_DEFAULT: FieldVis = { tags: false, roles: false, ids: false, address: true };
const FIELD_STORAGE_KEY = "yfi.scheduling.fields";
const FILTERS_STORAGE_KEY = "yfi.scheduling.filtersOpen";
const HIDDEN_TECH_STORAGE_KEY = "yfi.scheduling.hiddenTechs";
type ExportShift = "both" | "day" | "night";
// Radix Select forbids an empty-string item value; this stands in for "no role".
const NO_ROLE_VALUE = "__no_role__";
// FR-3: a failed sync is a portal state, not a job status. Solid red is Cannot complete, so
// failures are red WITH stripes, and neither can be mistaken for the other.
const SYNC_FAILED_STRIPES =
  "repeating-linear-gradient(135deg, transparent 0 5px, rgba(255,255,255,0.22) 5px 10px)";

// FR-4: one line saying what the pull from Zoho FSM did. "Nothing appeared"
// needs a reason as much as "five appeared" does, so this explains the
// skips rather than leaving an empty board unexplained.
function describeFsmImport(summary: FsmImportSummary | null | undefined): string | null {
  if (!summary) return null;
  if (summary.error) return `Couldn’t bring appointments in from Zoho FSM: ${summary.error}`;
  const movedOff = summary.movedOff ?? 0;
  const moved =
    movedOff > 0
      ? `${movedOff} appointment${movedOff === 1 ? "" : "s"} that ${movedOff === 1 ? "is" : "are"} on another date in Zoho FSM taken off this day`
      : null;
  if (summary.imported > 0) {
    const added = `${summary.imported} appointment${summary.imported === 1 ? "" : "s"} booked in Zoho FSM added to the board`;
    return moved ? `${added}; ${moved}` : added;
  }
  if (moved) return `${moved.charAt(0).toUpperCase()}${moved.slice(1)}.`;
  if (summary.scanned === 0) return "No appointments are booked in Zoho FSM for this date.";
  const r = summary.reasons;
  const parts = [
    r.alreadyOnBoard > 0 ? `${r.alreadyOnBoard} already on the board` : null,
    r.noKnownTechnician > 0 ? `${r.noKnownTechnician} assigned to someone not in the technician list` : null,
    r.cancelled > 0 ? `${r.cancelled} cancelled` : null,
    r.noWorkOrder > 0 ? `${r.noWorkOrder} with no work order` : null,
    r.noTimes > 0 ? `${r.noTimes} with no scheduled time` : null,
    (r.amcJob ?? 0) > 0 ? `${r.amcJob} AMC job${r.amcJob === 1 ? "" : "s"}, shown as ${r.amcJob === 1 ? "its" : "their"} AMC entr${r.amcJob === 1 ? "y" : "ies"}` : null,
  ].filter((part): part is string => part !== null);
  return `Zoho FSM has ${summary.scanned} appointment${summary.scanned === 1 ? "" : "s"} for this date; none added (${parts.join(", ")}).`;
}

export default function DailyScheduleDashboard({ technicians: initialTechnicians }: Props) {
  // Kept in state (seeded from the server prop) so an inline role change on the
  // board reflects immediately, without a round-trip to Technicians & Leave.
  const [technicians, setTechnicians] = useState(initialTechnicians);
  useEffect(() => setTechnicians(initialTechnicians), [initialTechnicians]);
  const [date, setDate] = useState(todayIso());
  const [config, setConfig] = useState<SchedulingConfig | null>(null);
  const [access, setAccess] = useState<SchedulingAccess | null>(null);
  const [version, setVersion] = useState<ScheduleVersion | null>(null);
  const [entries, setEntries] = useState<ScheduleEntry[]>([]);
  // Jobs from earlier days that are still running on this one: drawn here,
  // edited on their own day.
  const [carriedOver, setCarriedOver] = useState<ScheduleEntry[]>([]);
  // Appointments Zoho FSM has for this date that have no row to sit on.
  const [unplaced, setUnplaced] = useState<FsmUnplacedAppointment[]>([]);
  const [tags, setTags] = useState<TechnicianTag[]>([]);
  const [roles, setRoles] = useState<TechnicianRole[]>([]);
  const [services, setServices] = useState<TechnicianServiceType[]>([]);
  const [assignments, setAssignments] = useState<Record<string, TechnicianTag[]>>({});
  const [leaveRecords, setLeaveRecords] = useState<LeaveRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [tagFilters, setTagFilters] = useState<string[]>([]);
  const [roleFilters, setRoleFilters] = useState<string[]>([]);
  const [serviceFilters, setServiceFilters] = useState<string[]>([]);
  const [inverseFilter, setInverseFilter] = useState(false);
  const [hideOnLeave, setHideOnLeave] = useState(false);
  const [onlyUnscheduled, setOnlyUnscheduled] = useState(false);
  // Once the team has arranged the rows, the board opens in that order.
  // FR-12: the board opens grouped by site. FR-13: a row order the team
  // arranged by dragging is for that day only, and takes over when it exists.
  const [sortMode, setSortMode] = useState<SortMode>("site");
  const [dayOrder, setDayOrder] = useState<string[] | null>(null);
  // Row-order saves in flight, so a quiet reload does not undo one.
  const orderSavingRef = useRef(0);
  const [refreshing, setRefreshing] = useState(false);
  const [zoomIndex, setZoomIndex] = useState(ZOOM_DEFAULT_INDEX);
  const [fieldVis, setFieldVis] = useState<FieldVis>(FIELD_DEFAULT);
  const [fieldMenuOpen, setFieldMenuOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [hiddenTechIds, setHiddenTechIds] = useState<Set<string>>(new Set());

  const [addEntryFor, setAddEntryFor] = useState<{
    shift: ShiftType;
    technicianFsmId?: string;
    startTime?: string;
    endTime?: string;
  } | null>(null);
  const [selectedEntry, setSelectedEntry] = useState<ScheduleEntry | null>(null);
  /* DEV-393: pick several entries, then move them to another day or a new crew in one action. */
  const [selectMode, setSelectMode] = useState(false);
  const [picked, setPicked] = useState<{ date: string; ids: string[] }>({ date: "", ids: [] });
  const [moveFor, setMoveFor] = useState<ScheduleEntry[] | null>(null);
  /* DEV-489: AMC work booked from Add entry: the slot and crew, then the call out dialog. */
  const [amcBooking, setAmcBooking] = useState<{ key: number; booking: CallOutBooking } | null>(null);
  const [rejectOpen, setRejectOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [clearOpen, setClearOpen] = useState(false);
  const [submitOpen, setSubmitOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    scheduleService
      .getConfig()
      .then((cfg) => {
        // Every time on the board is read and written in the org's zone.
        setOrgTimeZone(cfg.org_timezone);
        setConfig(cfg);
      }).catch(() => toast.error("Failed to load shift configuration"));
    scheduleService.getMe().then(setAccess).catch(() => toast.error("Failed to load your scheduling access"));
    Promise.all([
      tagsService.listTags(),
      tagsService.listAssignmentsByTechnician(),
      rolesService.list(),
      serviceTypesService.list(),
    ])
      .then(([t, a, r, s]) => {
        setTags(t);
        setAssignments(a);
        setRoles(r);
        setServices(s);
      })
      .catch(() => toast.error("Failed to load technician attributes"));

    const stored = Number(window.localStorage.getItem(ZOOM_STORAGE_KEY));
    if (Number.isInteger(stored) && stored >= 0 && stored < ZOOM_STEPS.length) setZoomIndex(stored);

    try {
      const f = JSON.parse(window.localStorage.getItem(FIELD_STORAGE_KEY) || "null");
      if (f && typeof f === "object") setFieldVis({ ...FIELD_DEFAULT, ...f });
    } catch {
      /* keep defaults */
    }
    // Collapsed by default now, so an explicit "open" has to be restored too.
    const storedFilters = window.localStorage.getItem(FILTERS_STORAGE_KEY);
    if (storedFilters === "open") setFiltersOpen(true);
    else if (storedFilters === "closed") setFiltersOpen(false);
    try {
      const h = JSON.parse(window.localStorage.getItem(HIDDEN_TECH_STORAGE_KEY) || "[]");
      if (Array.isArray(h)) setHiddenTechIds(new Set(h));
    } catch {
      /* none hidden */
    }
  }, []);

  const toggleHiddenTech = (id: string) => {
    setHiddenTechIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      window.localStorage.setItem(HIDDEN_TECH_STORAGE_KEY, JSON.stringify([...next]));
      return next;
    });
  };
  // S1: bulk show/hide (Select all / Deselect all) for a shift's technicians.
  const setTechsHidden = (ids: string[], hidden: boolean) => {
    setHiddenTechIds((prev) => {
      const next = new Set(prev);
      ids.forEach((id) => (hidden ? next.add(id) : next.delete(id)));
      window.localStorage.setItem(HIDDEN_TECH_STORAGE_KEY, JSON.stringify([...next]));
      return next;
    });
  };

  // FR-1: change a technician's role directly from the board. Optimistic — the
  // row updates at once and reverts if the save fails.
  const handleRoleChange = async (fsmId: string, roleId: string | null) => {
    const roleName = roles.find((r) => r.id === roleId)?.name ?? null;
    const before = technicians;
    setTechnicians((list) =>
      list.map((t) => (t.fsm_resource_id === fsmId ? { ...t, role_id: roleId, role_name: roleName } : t)),
    );
    try {
      await techniciansService.updateAttributes([fsmId], { roleId });
      toast.success("Role updated");
    } catch (error) {
      setTechnicians(before);
      toast.error(error instanceof Error ? error.message : "Failed to update role");
    }
  };

  const setField = (key: keyof FieldVis, value: boolean) => {
    setFieldVis((prev) => {
      const next = { ...prev, [key]: value };
      window.localStorage.setItem(FIELD_STORAGE_KEY, JSON.stringify(next));
      return next;
    });
  };
  const toggleFilters = () => {
    setFiltersOpen((prev) => {
      window.localStorage.setItem(FILTERS_STORAGE_KEY, prev ? "closed" : "open");
      return !prev;
    });
  };

  // `reset` is used when the operating date changes: the previous day's
  // version and entries must not linger, or a "Rejected"/"Published" badge
  // from yesterday reads as though it belongs to the new date (D-04).
  // `silent` reloads in place (after an action) without swapping the board
  // for the loading skeleton.
  const dayRequestRef = useRef(0);
  // Bumped by every change made on the board. A reload that was already in
  // flight when a change was made is thrown away, or it would put the board
  // back to how it was before the change.
  const mutationSeqRef = useRef(0);
  // The day on screen, for callbacks that finish after the user has moved on.
  const dateRef = useRef(date);
  useEffect(() => {
    dateRef.current = date;
  }, [date]);
  const loadDay = useCallback(async (targetDate: string, options?: { reset?: boolean; silent?: boolean }) => {
    const requestId = ++dayRequestRef.current;
    const mutationSeq = mutationSeqRef.current;
    if (!options?.silent) setLoading(true);
    if (options?.reset) {
      setVersion(null);
      setEntries([]);
      setCarriedOver([]);
      setUnplaced([]);
      setDayOrder(null);
    }
    try {
      const [result, leave] = await Promise.all([
        scheduleService.getDay(targetDate),
        leaveService.listLeave({ status: "active" }),
      ]);
      // A newer load (another date, or a later refresh) supersedes this one.
      if (requestId !== dayRequestRef.current) return;
      if (options?.silent && mutationSeq !== mutationSeqRef.current) {
        // Something changed on the board while this was loading: look again.
        loadDay(targetDate, { silent: true });
        return;
      }
      setVersion(result.version);
      setEntries(result.entries);
      setCarriedOver(result.carriedOver ?? []);
      setUnplaced(result.unplaced ?? []);
      // A quiet reload keeps whatever sort the user has chosen since, and does
      // not put back an order that is being saved at this moment.
      if (!options?.silent || orderSavingRef.current === 0) setDayOrder(result.boardOrder ?? null);
      // Opening a day: its own arrangement if the team made one, else by site.
      if (!options?.silent) setSortMode(result.boardOrder ? "custom" : "site");
      setLeaveRecords(leave);
      // FR-4: appointments booked straight in FSM are pulled in when a day is
      // first opened.
      // The day is re-read from FSM every few minutes; only say so when it is
      // the first pull, something was added, or it failed.
      const pull = result.fsmImport;
      if (pull && (result.fsmFirstPull || pull.imported > 0 || (pull.movedOff ?? 0) > 0 || pull.error)) {
        const fsmMessage = describeFsmImport(pull);
        if (fsmMessage) toast.info(fsmMessage, { duration: 8000 });
      }
      // The server is re-reading FSM after answering; look again shortly, so
      // new bookings and statuses appear without waiting for the 5-minute poll.
      if (result.fsmRefreshing) {
        window.setTimeout(() => {
          if (dateRef.current === targetDate && !document.hidden) loadDay(targetDate, { silent: true });
        }, 45_000);
      }
    } catch (error) {
      if (requestId === dayRequestRef.current) {
        toast.error(error instanceof Error ? error.message : "Failed to load schedule");
      }
    } finally {
      if (requestId === dayRequestRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadDay(date, { reset: true });
  }, [date, loadDay]);

  // Keep an open board in step with FSM: reload quietly every few minutes.
  // The server re-reads FSM at most once per 5 minutes per day, so this is
  // cheap. It waits while a dialog is open, so it never pulls the rug.
  useEffect(() => {
    const id = setInterval(() => {
      if (document.hidden || selectedEntry || addEntryFor || submitOpen || moveFor || amcBooking) return;
      loadDay(date, { silent: true });
    }, 5 * 60_000);
    return () => clearInterval(id);
  }, [date, loadDay, selectedEntry, addEntryFor, submitOpen, moveFor, amcBooking]);

  const changeZoom = (delta: number) => {
    setZoomIndex((prev) => {
      const next = Math.min(ZOOM_STEPS.length - 1, Math.max(0, prev + delta));
      window.localStorage.setItem(ZOOM_STORAGE_KEY, String(next));
      return next;
    });
  };

  const zoom = ZOOM_STEPS[zoomIndex];

  const windows = useMemo(() => (config ? configuredWindows(config) : null), [config]);

  // Everything drawn on the board: the day's own entries, plus jobs from
  // earlier days that are still running.
  const boardEntries = useMemo(
    () => (carriedOver.length > 0 ? [...carriedOver, ...entries] : entries),
    [carriedOver, entries],
  );

  // Leave affecting the currently-selected date, keyed by technician.
  const leaveByTechnician = useMemo(() => {
    const map = new Map<string, LeaveRecord>();
    leaveRecords.forEach((record) => {
      if (leaveOverlapsDate(record, date)) map.set(record.technician_fsm_id, record);
    });
    return map;
  }, [leaveRecords, date]);

  const entriesByTechnician = useMemo(() => {
    const map = new Map<string, ScheduleEntry[]>();
    boardEntries.forEach((entry) => {
      (entry.schedule_entry_assignments ?? []).forEach((a) => {
        const list = map.get(a.technician_fsm_id) ?? [];
        list.push(entry);
        map.set(a.technician_fsm_id, list);
      });
    });
    return map;
  }, [boardEntries]);

  // FR-13: this day's arranged order as positions, for the sort.
  const dayOrderMap = useMemo(
    () => (dayOrder ? new Map(dayOrder.map((id, i) => [id, i])) : undefined),
    [dayOrder],
  );

  // FR-6: a technician's "site" is the address of their earliest appointment
  // that day; used by the "Site" grouping to cluster same-address crews.
  const siteByTechnician = useMemo(() => {
    const map = new Map<string, string>();
    entriesByTechnician.forEach((list, techId) => {
      const first = list
        .filter((e) => (e.address ?? "").trim())
        .sort((a, b) => new Date(a.start_at).getTime() - new Date(b.start_at).getTime())[0];
      if (first?.address) map.set(techId, first.address.trim());
    });
    return map;
  }, [entriesByTechnician]);

  // FR-3: which FSM statuses are on the board today, so the legend lists the
  // usual ones plus anything unusual that is actually present.
  const presentStates = useMemo(() => {
    const set = new Set<AppointmentState>();
    boardEntries.forEach((e) => {
      if (e.entry_type !== "free_text" && e.fsm_appointment_id) set.add(resolveAppointmentState(e.fsm_status));
    });
    return set;
  }, [boardEntries]);

  // FR-2: role id → highlight colour, so each technician's row is tinted by
  // their role (Driver / Technician-Driver = red by default; others as set).
  const roleColorById = useMemo(() => {
    const map = new Map<string, string>();
    roles.forEach((r) => {
      if (r.color) map.set(r.id, r.color);
    });
    return map;
  }, [roles]);

  const anyCategoryFilter = tagFilters.length > 0 || roleFilters.length > 0 || serviceFilters.length > 0;

  const visibleTechnicians = useMemo(() => {
    let list = technicians.filter(isListedTechnician);

    if (search.trim()) {
      const q = search.trim().toLowerCase();
      list = list.filter(
        (t) =>
          t.display_name.toLowerCase().includes(q) ||
          boardEntries.some(
            (e) =>
              e.schedule_entry_assignments?.some((a) => a.technician_fsm_id === t.fsm_resource_id) &&
              [e.title, e.fsm_work_order_name, e.fsm_appointment_name, e.client_name, e.address]
                .filter(Boolean)
                .some((v) => v!.toLowerCase().includes(q)),
          ),
      );
    }

    // Role / Service / Tag filters (#8). A technician "matches" when they pass
    // every active category (OR within a category). The inverse toggle (#1)
    // flips it to show everyone who does NOT match.
    if (anyCategoryFilter) {
      const matches = (t: TechnicianReference) => {
        const roleOk = roleFilters.length === 0 || (t.role_id ? roleFilters.includes(t.role_id) : false);
        const serviceOk =
          serviceFilters.length === 0 || (t.service_type_id ? serviceFilters.includes(t.service_type_id) : false);
        const tagOk =
          tagFilters.length === 0 ||
          (assignments[t.fsm_resource_id] ?? []).some((tag) => tagFilters.includes(tag.id));
        return roleOk && serviceOk && tagOk;
      };
      list = list.filter((t) => matches(t) !== inverseFilter);
    }

    // Hide technicians on leave for this date (#7).
    if (hideOnLeave) list = list.filter((t) => !leaveByTechnician.has(t.fsm_resource_id));

    // Only technicians with no scheduled work this day (#6).
    if (onlyUnscheduled) list = list.filter((t) => (entriesByTechnician.get(t.fsm_resource_id) ?? []).length === 0);

    // S1: individually hidden technicians never appear on the board (or PDF).
    if (hiddenTechIds.size > 0) list = list.filter((t) => !hiddenTechIds.has(t.fsm_resource_id));

    return orderTechnicians(list, sortMode, roles, services, siteByTechnician, dayOrderMap);
  }, [
    technicians,
    search,
    boardEntries,
    anyCategoryFilter,
    roleFilters,
    serviceFilters,
    tagFilters,
    inverseFilter,
    assignments,
    hideOnLeave,
    leaveByTechnician,
    onlyUnscheduled,
    entriesByTechnician,
    hiddenTechIds,
    sortMode,
    roles,
    services,
    siteByTechnician,
    dayOrderMap,
  ]);

  // A technician's row is in the grid of their own shift, whatever the hours
  // of their jobs (team decision, 2 Oct 2026). A technician with no shift set
  // is on neither grid (decision 9 Oct 2026): the board says how many are
  // missing, so the team sets their shift in Technicians & Leave.
  const sectionTechnicians = useMemo(() => {
    const belongs = (t: TechnicianReference, key: ShiftKey) =>
      t.shift === (key === "night" ? "night" : "morning");
    const active = technicians.filter(isListedTechnician);
    return {
      night: visibleTechnicians.filter((t) => belongs(t, "night")),
      day: visibleTechnicians.filter((t) => belongs(t, "day")),
      nightPick: active.filter((t) => belongs(t, "night")),
      dayPick: active.filter((t) => belongs(t, "day")),
      // Active technicians with no shift set: not on either grid.
      noShift: active.filter((t) => !t.shift),
    };
  }, [visibleTechnicians, technicians]);

  // Each grid's hours for the day (lib/scheduling/board-layout.ts): its usual
  // hours, stretched to show every job on its rows in full. `gridEntryIds`
  // is what each grid draws; `offDay` holds entries on this day's list that
  // no longer fall on this date at all.
  const layout = useMemo(() => {
    if (!windows) return null;
    const offDay = boardEntries.filter((entry) => !entry.carried_over && !onThisDay(entry, date, windows));
    const gridOf = (key: ShiftKey, bounds: Bounds) => {
      const ids = new Set<string>();
      const ranges: MinuteRange[] = [];
      sectionTechnicians[key].forEach((t) =>
        entriesForGrid(entriesByTechnician.get(t.fsm_resource_id) ?? [], t.shift, key, date, windows).forEach(
          (entry) => {
            if (ids.has(entry.id)) return;
            ids.add(entry.id);
            if (entry.fsm_schedule_type !== "All Day") ranges.push(entryRange(entry, date));
          },
        ),
      );
      return { fitted: fitGrid(bounds, ranges, windows), ids };
    };
    const night = gridOf("night", windows.night);
    const day = gridOf("day", windows.day);
    return {
      fitted: { night: night.fitted, day: day.fitted },
      gridEntryIds: { night: night.ids, day: day.ids },
      offDay,
    };
  }, [windows, boardEntries, entriesByTechnician, sectionTechnicians, date]);

  // The grids' hours as objects that only change when the hours do, so the
  // memoised rows are not re-rendered by every unrelated edit.
  const nightStart = layout?.fitted.night.start ?? null;
  const nightEnd = layout?.fitted.night.end ?? null;
  const dayStart = layout?.fitted.day.start ?? null;
  const dayEnd = layout?.fitted.day.end ?? null;
  const nightBounds = useMemo<FittedBounds | null>(
    () =>
      windows && nightStart !== null && nightEnd !== null
        ? {
          start: nightStart,
          end: nightEnd,
          configured: windows.night,
          stretched: nightStart !== windows.night.start || nightEnd !== windows.night.end,
        }
        : null,
    [windows, nightStart, nightEnd],
  );
  const dayBounds = useMemo<FittedBounds | null>(
    () =>
      windows && dayStart !== null && dayEnd !== null
        ? {
          start: dayStart,
          end: dayEnd,
          configured: windows.day,
          stretched: dayStart !== windows.day.start || dayEnd !== windows.day.end,
        }
        : null,
    [windows, dayStart, dayEnd],
  );

  // The team sets each grid's usual hours on the board. Saved for everyone.
  const saveShiftHours = async (shift: ShiftKey, start: string, end: string) => {
    const updated = await scheduleService.updateConfig(
      shift === "night" ? { night_shift_start: start, night_shift_end: end } : { day_shift_start: start, day_shift_end: end },
    );
    setConfig(updated);
    toast.success(`${shift === "night" ? "Night" : "Morning"} shift hours saved for everyone`);
  };

  const isEditable = version?.status === "draft" || version?.status === "draft_revision";

  // The selection belongs to the day it was made on.
  const pickedIds = picked.date === date ? picked.ids : [];
  const pickedEntries = entries.filter((e) => pickedIds.includes(e.id));
  const clearPicked = () => setPicked({ date, ids: [] });

  // A job carried over from an earlier day is changed on that day's board.
  const openEntry = useCallback((entry: ScheduleEntry) => {
    /* DEV-393: while selecting, a click picks or drops the entry instead of opening it. */
    if (selectMode && !entry.carried_over) {
      setPicked((prev) => {
        const ids = prev.date === date ? prev.ids : [];
        return { date, ids: ids.includes(entry.id) ? ids.filter((x) => x !== entry.id) : [...ids, entry.id] };
      });
      return;
    }
    if (!entry.carried_over) {
      setSelectedEntry(entry);
      return;
    }
    const day = formatZonedDate(zonedTimeToUtc(entry.operating_date, "12:00"), {
      weekday: "short",
      day: "numeric",
      month: "short",
    });
    toast.info(`${entryLabel(entry)} belongs to ${day} and runs on into this day. Change it on that day’s board.`, {
      duration: 8000,
      action: { label: `Open ${day}`, onClick: () => setDate(entry.operating_date) },
    });
  }, [selectMode, date]);

  const hasCustomOrder = dayOrder !== null;
  const defaultSortMode: SortMode = hasCustomOrder ? "custom" : "site";

  // Rows dragged into a new order on the board. `sectionIds` is the order the
  // shift section showed; the move is applied to the whole team's list (so
  // technicians filtered out of view keep their place), saved for everyone,
  // and the board switches to the Custom order. Optimistic, reverted on error.
  // Rows dragged into a new order on the board, one row or a selected block.
  // `sectionIds` is the order the shift section showed; `techIds` the block in
  // its current order; `toIndex` where it lands among the other rows. The move
  // is applied to the whole team's list (so technicians filtered out of view
  // keep their place) and saved for THIS DAY (FR-13, decided 2 Oct 2026).
  // Optimistic, reverted on error.
  const handleReorder = async (sectionIds: string[], techIds: string[], toIndex: number) => {
    const block = new Set(techIds);
    const moved = sectionIds.filter((id) => !block.has(id));
    moved.splice(toIndex, 0, ...techIds);
    const prevId = moved[toIndex - 1] ?? null;
    const nextId = moved[toIndex + techIds.length] ?? null;

    const order = orderTechnicians(technicians, sortMode, roles, services, siteByTechnician, dayOrderMap)
      .map((t) => t.fsm_resource_id)
      .filter((id) => !block.has(id));
    let insertAt = prevId ? order.indexOf(prevId) + 1 : nextId ? order.indexOf(nextId) : 0;
    if (insertAt < 0) insertAt = order.length;
    order.splice(insertAt, 0, ...techIds);

    const beforeOrder = dayOrder;
    const beforeSort = sortMode;
    const forDate = date;
    setDayOrder(order);
    setSortMode("custom");
    orderSavingRef.current += 1;
    try {
      await techniciansService.saveBoardOrder(order, forDate);
      if (beforeSort !== "custom") toast.success("Order saved for this day — the board now uses it");
    } catch (error) {
      // Put the old order back only if the same day is still on screen.
      if (dateRef.current === forDate) {
        setDayOrder(beforeOrder);
        setSortMode(beforeSort);
      }
      toast.error(error instanceof Error ? error.message : "Couldn't save the row order");
    } finally {
      orderSavingRef.current -= 1;
    }
  };

  // FR-5: apply a bar's new time / technicians. The board updates at once and
  // the save runs in the background; if it fails, the day reloads from the
  // server so the board never shows a change that didn't happen.
  const saveEntryPlacement = async (
    entry: ScheduleEntry,
    next: { startAt: string; endAt: string; technicianFsmIds: string[]; shift?: ShiftType },
    message: string,
    allowUndo: boolean,
  ) => {
    const currentIds = (entry.schedule_entry_assignments ?? []).map((a) => a.technician_fsm_id);
    const techsChanged =
      currentIds.length !== next.technicianFsmIds.length ||
      next.technicianFsmIds.some((id) => !currentIds.includes(id));
    const payload: UpdateEntryInput = { id: entry.id };
    // Compare instants, not strings: the database hands times over with an
    // offset and the board makes them with Z. Send the Z form.
    const iso = (v: string) => new Date(v).toISOString();
    if (iso(next.startAt) !== iso(entry.start_at) || iso(next.endAt) !== iso(entry.end_at)) {
      payload.startAt = iso(next.startAt);
      payload.endAt = iso(next.endAt);
    }
    if (techsChanged) payload.technicianFsmIds = next.technicianFsmIds;
    mutationSeqRef.current += 1;
    // Keep the shift it is filed under in step with where it now sits.
    const shift = next.shift ?? entry.shift;
    if (shift !== entry.shift && payload.startAt) payload.shift = shift;

    const updated: ScheduleEntry = {
      ...entry,
      start_at: next.startAt,
      end_at: next.endAt,
      shift: payload.shift ?? entry.shift,
      schedule_entry_assignments: techsChanged
        ? next.technicianFsmIds.map(
          (techId) =>
            entry.schedule_entry_assignments?.find((a) => a.technician_fsm_id === techId) ?? {
              id: `pending-${techId}`,
              technician_fsm_id: techId,
              technician_reference: {
                display_name: technicians.find((t) => t.fsm_resource_id === techId)?.display_name ?? techId,
              },
            },
        )
        : entry.schedule_entry_assignments,
    };
    setEntries((list) => list.map((e) => (e.id === entry.id ? updated : e)));

    try {
      await scheduleService.updateEntry(payload);
      if (allowUndo) {
        toast.success(message, {
          duration: 6000,
          action: {
            label: "Undo",
            onClick: () =>
              saveEntryPlacement(
                updated,
                { startAt: entry.start_at, endAt: entry.end_at, technicianFsmIds: currentIds, shift: entry.shift },
                "Change undone",
                false,
              ),
          },
        });
      } else {
        toast.success(message, { duration: 2500 });
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Couldn't save that change");
      loadDay(date, { silent: true });
    }
  };

  const commitEntryChange = (c: EntryDragCommit) => {
    const { entry } = c;
    const currentIds = (entry.schedule_entry_assignments ?? []).map((a) => a.technician_fsm_id);
    const targetName = technicians.find((t) => t.fsm_resource_id === c.targetTech)?.display_name ?? "technician";

    // FR-14: a Ctrl-drag copies. A note is copied to where it lands, as a
    // separate note; an appointment gains the technician it lands on and keeps
    // its time, since the time is shared by everyone on it.
    if (c.copy) {
      if (entry.entry_type === "free_text") {
        if (!version) return;
        const startAt = isoAtZonedMinutes(date, c.startMin);
        const endAt = isoAtZonedMinutes(date, c.endMin);
        const shift = windows ? homeShift({ startMin: c.startMin, endMin: c.endMin }, windows) : entry.shift;
        // Shown at once, then swapped for the saved copy; taken off if the
        // save fails. Nothing waits on a reload of the day.
        const tempId = `pending-copy-${Date.now()}`;
        const optimistic: ScheduleEntry = {
          ...entry,
          id: tempId,
          shift,
          start_at: startAt,
          end_at: endAt,
          origin: "portal",
          sync_status: "not_ready",
          carried_over: false,
          schedule_entry_assignments: [
            {
              id: `${tempId}-a`,
              technician_fsm_id: c.targetTech,
              technician_reference: { display_name: targetName },
            },
          ],
        };
        mutationSeqRef.current += 1;
        setEntries((list) => [...list, optimistic]);
        scheduleService
          .addEntry({
            scheduleVersionId: version.id,
            entryType: "free_text",
            shift,
            operatingDate: date,
            startAt,
            endAt,
            technicianFsmIds: [c.targetTech],
            title: entry.title ?? "Note",
            notes: entry.notes ?? null,
          })
          .then((saved) => {
            setEntries((list) =>
              list.map((e) =>
                e.id === tempId
                  ? { ...optimistic, ...saved, schedule_entry_assignments: optimistic.schedule_entry_assignments }
                  : e,
              ),
            );
            toast.success(`Note copied to ${targetName} · ${formatRange(c.startMin, c.endMin)}`);
          })
          .catch((error) => {
            setEntries((list) => list.filter((e) => e.id !== tempId));
            toast.error(error instanceof Error ? error.message : "Couldn’t copy the note");
          });
        return;
      }
      if (currentIds.includes(c.targetTech)) {
        toast.info(`${targetName} is already on this appointment`);
        return;
      }
      saveEntryPlacement(
        entry,
        { startAt: entry.start_at, endAt: entry.end_at, technicianFsmIds: [...currentIds, c.targetTech] },
        `Added ${targetName}`,
        true,
      );
      return;
    }

    // Replace the technician the bar was dragged FROM with the target, keeping
    // any other assignees.
    const technicianFsmIds = c.techChanged
      ? Array.from(new Set([...currentIds.map((id) => (id === c.sourceTech ? c.targetTech : id)), c.targetTech]))
      : currentIds;
    // Minutes are counted from this board's midnight, so that is the day they
    // are turned back into instants on. An end that did not move keeps its
    // exact value.
    const startAt = c.startMin !== c.origStartMin ? isoAtZonedMinutes(date, c.startMin) : entry.start_at;
    const endAt = c.endMin !== c.origEndMin ? isoAtZonedMinutes(date, c.endMin) : entry.end_at;
    const shift =
      c.timeChanged && windows ? homeShift({ startMin: c.startMin, endMin: c.endMin }, windows) : entry.shift;

    const range = formatRange(c.startMin, c.endMin);
    const resized = c.timeChanged && c.startMin === c.origStartMin;
    const message = c.techChanged
      ? c.timeChanged
        ? `Reassigned to ${targetName} · ${range}`
        : `Reassigned to ${targetName}`
      : resized
        ? `Now ${range} (${formatDuration(c.endMin - c.startMin)})`
        : `Moved to ${range}`;

    saveEntryPlacement(entry, { startAt, endAt, technicianFsmIds, shift }, message, true);
  };

  const toggleTagFilter = (tagId: string) => {
    setTagFilters((prev) => (prev.includes(tagId) ? prev.filter((t) => t !== tagId) : [...prev, tagId]));
  };
  const toggleRoleFilter = (id: string) =>
    setRoleFilters((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  const toggleServiceFilter = (id: string) =>
    setServiceFilters((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

  // "Return to the default view" (#14): clear every filter and sort.
  const resetView = () => {
    setSearch("");
    setTagFilters([]);
    setRoleFilters([]);
    setServiceFilters([]);
    setInverseFilter(false);
    setHideOnLeave(false);
    setOnlyUnscheduled(false);
    setSortMode(defaultSortMode);
  };
  const viewCustomised =
    search.trim() !== "" ||
    anyCategoryFilter ||
    inverseFilter ||
    hideOnLeave ||
    onlyUnscheduled ||
    sortMode !== defaultSortMode;

  const handleRefresh = async () => {
    setRefreshing(true);
    let refreshMessage: string | null = null;
    try {
      // Adopt any direct FSM edits for THIS day before reloading. Scoped to
      // the visible date so a refresh costs one FSM read per entry on screen
      // rather than one per entry across every scheduled day.
      //
      // We don't announce "updated in FSM" -- Zoho's automation bumps every
      // appointment, so that message was just noise.
      const reconciled = await scheduleService.reconcile(date);
      refreshMessage = describeFsmImport(reconciled.fsmImport);
    } catch {
      // Non-fatal: still reload the local view even if reconciliation fails.
    }
    await loadDay(date, { silent: true });
    setRefreshing(false);
    if (refreshMessage) toast.info(refreshMessage, { duration: 8000 });
  };

  // E1: submitting opens a dialog to choose an approver or publish now.
  const handleSubmitted = () => {
    setSubmitOpen(false);
    loadDay(date, { silent: true });
  };

  const handleApprove = async () => {
    if (!version) return;
    setSubmitting(true);
    try {
      const { version: updated, results } = await scheduleService.approve(version.id);
      setVersion(updated);
      const failed = results.filter((r) => r.status === "failed").length;
      if (failed > 0) {
        toast.warning(
          `Approved, but ${failed} entr${failed === 1 ? "y" : "ies"} failed to sync: ${describeSyncFailures(results)}`,
          { duration: 12000 },
        );
      } else {
        toast.success("Schedule approved and published to FSM");
      }

      loadDay(date, { silent: true });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to approve");
    } finally {
      setSubmitting(false);
    }
  };

  const handleRetrySync = async () => {
    if (!version) return;
    setSubmitting(true);
    try {
      const { version: updated, results } = await scheduleService.retrySync(version.id);
      setVersion(updated);
      const failed = results.filter((r) => r.status === "failed").length;
      if (failed > 0)
        toast.warning(
          `${failed} entr${failed === 1 ? "y" : "ies"} still failing: ${describeSyncFailures(results)}`,
          { duration: 12000 },
        );
      else toast.success("All entries synced to Zoho FSM");
      loadDay(date, { silent: true });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to retry sync");
    } finally {
      setSubmitting(false);
    }
  };

  const handleReject = async (reason: string) => {
    if (!version) return;
    setSubmitting(true);
    try {
      const updated = await scheduleService.reject(version.id, reason);
      setVersion(updated);
      setRejectOpen(false);
      toast.success("Schedule rejected");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to reject");
    } finally {
      setSubmitting(false);
    }
  };

  const handleClear = async () => {
    if (!version) return;
    setSubmitting(true);
    try {
      const { removed } = await scheduleService.clearDay(version.id);
      toast.success(removed === 0 ? "The schedule was already empty" : `Cleared ${removed} entr${removed === 1 ? "y" : "ies"}`);
      setClearOpen(false);
      loadDay(date, { silent: true });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to clear the schedule");
    } finally {
      setSubmitting(false);
    }
  };

  const handleReopen = async () => {
    if (!version) return;
    setSubmitting(true);
    try {
      const updated = await scheduleService.reopen(version.id);
      setVersion(updated);
      toast.success("Reopened for editing — make your changes and submit again");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to reopen");
    } finally {
      setSubmitting(false);
    }
  };

  const handleCreateRevision = async () => {
    setSubmitting(true);
    try {
      // The day is addressed by its operating date now; the server resolves
      // which version is current.
      const revision = await scheduleService.createRevision(date);
      setVersion(revision);
      toast.success("Draft revision created -- add new work, then submit for approval");
      loadDay(date, { silent: true });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to create revision");
    } finally {
      setSubmitting(false);
    }
  };

  // E4: build a real, sheet-style PDF (not a webpage screenshot) from the
  // currently visible technicians and their appointments, honouring the
  // filters, field choices, and hidden technicians, then download it.
  // E4: build a PDF that mirrors the board -- technician rows tinted by role,
  // hour columns, bars at their times coloured by FSM status, lanes for
  // overlaps, leave, and the legend -- honouring the filters, field choices
  // and visible technicians, then download it.
  const handleExport = (which: ExportShift) => {
    if (!nightBounds || !dayBounds) return;
    // The same rows and bars as the board: see placeRowEntries.
    const buildSection = (
      shift: ShiftKey,
      title: string,
      bounds: FittedBounds,
      techs: TechnicianReference[],
    ): PdfSection => {
      const rows: PdfRow[] = techs.map((t) => {
        const placements = placeRowEntries(
          entriesForGrid(entriesByTechnician.get(t.fsm_resource_id) ?? [], t.shift, shift, date, windows!),
          bounds,
          date,
        );
        const leave = leaveByTechnician.get(t.fsm_resource_id);
        const { laneOf, laneCount } = laneLayout(placements.map((p) => p.entry));
        const bars: PdfBar[] = placements.map(({ entry: e, placed }) => {
          const isFreeText = e.entry_type === "free_text";
          const { primaryText, secondaryText } = entryText(e, fieldVis, placed.allDay);
          return {
            leftPct: placed.leftPct,
            widthPct: placed.widthPct,
            lane: laneOf.get(e.id) ?? 0,
            allDay: placed.allDay,
            continuesBefore: placed.clippedStart,
            continuesAfter: placed.clippedEnd,
            primary: primaryText,
            secondary: secondaryText,
            timeLabel: placed.allDay ? "All Day" : formatRange(placed.startMin, placed.endMin),
            state: isFreeText ? "note" : e.fsm_appointment_id ? resolveAppointmentState(e.fsm_status) : "scheduled",
            syncFailed: e.sync_status === "failed",
            conflictsWithLeave: leave ? entryOverlapsLeave(e, leave) : false,
          };
        });
        return {
          technician: t.display_name,
          role: t.role_name ?? null,
          roleColor: t.role_id ? (roleColorById.get(t.role_id) ?? null) : null,
          service: t.service_type_name ?? null,
          tags: (assignments[t.fsm_resource_id] ?? []).map((x) => x.name),
          leave: leave ? leave.leave_type : null,
          laneCount,
          bars,
        };
      });
      return {
        title,
        window: formatRange(bounds.start, bounds.end),
        bounds,
        usualHours: bounds.stretched ? bounds.configured : null,
        rows,
      };
    };

    const sections: PdfSection[] = [];
    if (which === "both" || which === "night")
      sections.push(buildSection("night", "Night Shift", nightBounds, sectionTechnicians.night));
    if (which === "both" || which === "day")
      sections.push(buildSection("day", "Morning Shift", dayBounds, sectionTechnicians.day));

    exportSchedulePdf({
      date,
      dateLabel: formatZonedDate(zonedTimeToUtc(date, "12:00"), {
        weekday: "long",
        day: "numeric",
        month: "long",
        year: "numeric",
      }),
      generatedAt: formatZonedDateTime(Date.now()),
      sections,
      fieldVis,
      legendStates: APPOINTMENT_STATE_ORDER.filter((state) => presentStates.has(state) || HEADLINE_STATES.has(state)),
    });
    setExportOpen(false);
  };

  return (
    <>
      <div className="flex flex-col gap-6 print:gap-2">
        <div className="print:hidden">
          {/* Primary actions sit at the top (YFI v1.5) so Approve / Reject are
              reachable without scrolling past the whole schedule; on the
              right of the heading, as on the other pages (2 Nov). */}
          <PageHeading
            eyebrow="Scheduling"
            title="Daily schedule"
            description="Day and night shifts, synced with Zoho FSM and versioned through approval."
            actions={
              <div className="flex flex-wrap items-center gap-2">
                {isEditable && (
                  <>
                    <Button variant="outline" onClick={() => setAddEntryFor({ shift: "day" })}>
                      <Plus className="size-4" />
                      Add Entry
                    </Button>
                    <Button variant="outline" onClick={() => setClearOpen(true)} disabled={submitting || entries.length === 0}>
                      <Eraser className="size-4" />
                      Clear Schedule
                    </Button>
                    <Button onClick={() => setSubmitOpen(true)} disabled={submitting || entries.length === 0}>
                      Submit Whole Day
                    </Button>
                  </>
                )}
                {version?.status === "pending_approval" && access?.isApprover && (
                  <>
                    <Button variant="destructive" onClick={() => setRejectOpen(true)} disabled={submitting}>
                      Reject
                    </Button>
                    <Button onClick={handleApprove} disabled={submitting}>
                      Approve
                    </Button>
                  </>
                )}
                {version?.status === "rejected" && (
                  <Button variant="outline" onClick={handleReopen} disabled={submitting}>
                    Reopen for Editing
                  </Button>
                )}
                {(version?.status === "sync_failed" || version?.status === "partially_synced") && access?.isApprover && (
                  <Button variant="outline" onClick={handleRetrySync} disabled={submitting}>
                    <RefreshCw className="size-4" />
                    Retry Failed Sync
                  </Button>
                )}
                {(version?.status === "published" || version?.status === "partially_synced") && (
                  <Button variant="outline" onClick={handleCreateRevision} disabled={submitting}>
                    Add Work (Create Revision)
                  </Button>
                )}
              </div>
            }
          />
        </div>
        {/* 2 Nov: the day's controls in one card, as the other pages' toolbars are. */}
        <Card className="gap-3 p-4 print:hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 print:hidden">
          <div className="flex flex-wrap items-center gap-2">
            <DateNav
              date={date}
              onChange={setDate}
              onStep={(delta) => setDate(addDaysIso(date, delta))}
              onToday={() => setDate(todayIso())}
              isToday={date === todayIso()}
            />
            <Hint label="Refresh from FSM">
              <span tabIndex={0} className="inline-flex">
                <Button aria-label="Refresh from FSM" variant="ghost" size="icon" onClick={handleRefresh} disabled={refreshing}>
                  <RefreshCw className={cn("size-4", refreshing && "animate-spin")} />
                </Button>
              </span>
            </Hint>
          </div>

          {/* Wraps on narrow screens so the toolbar never widens the page. */}
          <div className="flex flex-wrap items-center gap-2">
            {/* Zoom widens the time track so entry text stops being clipped. */}
            <div className="flex items-center gap-0.5 rounded-md border px-1">
              <Hint label="Zoom out">
                <span tabIndex={0} className="inline-flex">
                  <Button
                    aria-label="Zoom out"
                    variant="ghost"
                    size="icon"
                    className="size-7"
                    onClick={() => changeZoom(-1)}
                    disabled={zoomIndex === 0}
                  >
                    <ZoomOut className="size-4" />
                  </Button>
                </span>
              </Hint>
              <span className="text-muted-foreground w-11 text-center text-xs tabular-nums">
                {Math.round(zoom * 100)}%
              </span>
              <Hint label="Zoom in">
                <span tabIndex={0} className="inline-flex">
                  <Button
                    aria-label="Zoom in"
                    variant="ghost"
                    size="icon"
                    className="size-7"
                    onClick={() => changeZoom(1)}
                    disabled={zoomIndex === ZOOM_STEPS.length - 1}
                  >
                    <ZoomIn className="size-4" />
                  </Button>
                </span>
              </Hint>
            </div>
            {/* E3: eye menu — show/hide row fields on the board (and in PDF). */}
            <div className="relative">
              <Hint label="Show / hide fields">
                <Button variant="outline" size="sm" onClick={() => setFieldMenuOpen((v) => !v)}>
                  <Eye className="size-4" />
                  Fields
                </Button>
              </Hint>
              {fieldMenuOpen && (
                <>
                  <div className="fixed inset-0 z-40" onClick={() => setFieldMenuOpen(false)} />
                  <div className="bg-popover absolute right-0 z-50 mt-1 w-52 rounded-md border p-2 shadow-md">
                    <p className="text-muted-foreground mb-1 px-1 text-[11px]">Show on each row</p>
                    {([
                      ["address", "Address"],
                      ["ids", "Work order / appointment IDs"],
                      ["tags", "Technician tags"],
                      ["roles", "Role & service"],
                    ] as [keyof FieldVis, string][]).map(([key, label]) => (
                      <label key={key} className="hover:bg-muted/50 flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-sm">
                        <input type="checkbox" checked={fieldVis[key]} onChange={(e) => setField(key, e.target.checked)} />
                        <span>{label}</span>
                      </label>
                    ))}
                  </div>
                </>
              )}
            </div>

            {/* E4: export the current view as a PDF. */}
            <Hint label="Export as PDF">
              <Button variant="outline" size="sm" onClick={() => setExportOpen(true)}>
                <Printer className="size-4" />
                Export
              </Button>
            </Hint>

            <Button variant="outline" size="sm" onClick={() => setHistoryOpen(true)}>
              <HistoryIcon className="size-4" />
              History
            </Button>

            {/* DEV-393: select entries to move them to another day or a new crew together. */}
            {access?.canEdit && (
              <Hint label={selectMode ? "Stop selecting" : "Select entries to move them to another day or a new crew"}>
                <Button
                  variant={selectMode ? "default" : "outline"}
                  size="sm"
                  aria-pressed={selectMode}
                  onClick={() => {
                    setSelectMode((v) => !v);
                    clearPicked();
                  }}
                >
                  <ListChecks className="size-4" />
                  {selectMode ? "Selecting" : "Select"}
                </Button>
              </Hint>
            )}
          </div>
        </div>

        {/* E5: the whole search + filter area collapses; the action buttons
            below stay put. */}
        <div className="print:hidden">
          <button
            type="button"
            onClick={toggleFilters}
            className="text-muted-foreground hover:text-foreground flex items-center gap-1.5 text-xs font-medium"
          >
            <SlidersHorizontal className="size-3.5" />
            Search &amp; filters
            {filtersOpen ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
          </button>
        </div>
        <div className={`flex flex-col gap-2 print:hidden ${filtersOpen ? "" : "hidden"}`}>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              aria-label="Search the schedule"
              placeholder="Search..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-full sm:w-80"
            />

            {/* Inverse toggle (#1): flips the role/service/tag filters to show
                everyone who does NOT match. */}
            <Hint label="Show technicians who do NOT match the selected filters">
              <span tabIndex={0} className="inline-flex">
                <Button
                  size="sm"
                  variant={inverseFilter ? "default" : "outline"}
                  onClick={() => setInverseFilter((v) => !v)}
                  disabled={!anyCategoryFilter}
                >
                  {inverseFilter ? "Excluding matches" : "Invert filter"}
                </Button>
              </span>
            </Hint>

            <Button
              size="sm"
              variant={hideOnLeave ? "default" : "outline"}
              onClick={() => setHideOnLeave((v) => !v)}
            >
              Hide on-leave
            </Button>
            <Hint label="Show only technicians with no scheduled work today">
              <Button
                size="sm"
                variant={onlyUnscheduled ? "default" : "outline"}
                onClick={() => setOnlyUnscheduled((v) => !v)}
              >
                No scheduled work
              </Button>
            </Hint>

            {/* Sort is one choice out of four, so it is a select rather than
                four competing buttons -- those read as filters you can
                combine, which is exactly what they are not. */}
            <div className="ml-auto flex items-center gap-1.5">
              <span className="text-muted-foreground text-xs">Sort</span>
              <Select value={sortMode} onValueChange={(v) => setSortMode(v as SortMode)}>
                <SelectTrigger size="sm" className="w-[130px]" aria-label="Sort technicians">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {/* FR-6: "Supervisor" groups each team under its supervisor (the
                      default); "Site" groups technicians by appointment address. */}
                  {/* The team's own row order, arranged by dragging rows. */}
                  <SelectItem value="custom" disabled={!hasCustomOrder}>
                    {hasCustomOrder ? "Arranged for this day" : "Arranged (drag rows to arrange this day)"}
                  </SelectItem>
                  <SelectItem value="site">Site</SelectItem>
                  <SelectItem value="default">Supervisor</SelectItem>
                  <SelectItem value="name">Name</SelectItem>
                  <SelectItem value="role">Role</SelectItem>
                  <SelectItem value="service">Service</SelectItem>
                </SelectContent>
              </Select>
              {viewCustomised && (
                <Hint label="Return to the default view">
                  <Button size="sm" variant="ghost" onClick={resetView}>
                    Reset view
                  </Button>
                </Hint>
              )}
            </div>
          </div>

          {/* Filter chips: Role, Service, Tag (#8). */}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
            {roles.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-muted-foreground text-xs">Role:</span>
                {roles.map((r) => (
                  <Button
                    key={r.id}
                    size="sm"
                    variant={roleFilters.includes(r.id) ? "default" : "outline"}
                    onClick={() => toggleRoleFilter(r.id)}
                  >
                    {r.name}
                  </Button>
                ))}
              </div>
            )}
            {services.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-muted-foreground text-xs">Service:</span>
                {services.map((s) => (
                  <Button
                    key={s.id}
                    size="sm"
                    variant={serviceFilters.includes(s.id) ? "default" : "outline"}
                    onClick={() => toggleServiceFilter(s.id)}
                  >
                    {s.name}
                  </Button>
                ))}
              </div>
            )}
            {tags.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-muted-foreground text-xs">Tags:</span>
                {tags.map((tag) => (
                  <Button
                    key={tag.id}
                    size="sm"
                    variant={tagFilters.includes(tag.id) ? "default" : "outline"}
                    onClick={() => toggleTagFilter(tag.id)}
                  >
                    {tag.name}
                  </Button>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* The day's state in words, when there is something to say; its buttons sit by the heading. */}
        {(version?.status === "pending_approval" && !access?.isApprover) ||
        version?.status === "rejected" ||
        version?.status === "sync_failed" ||
        version?.status === "partially_synced" ? (
          <div className="flex flex-wrap items-center gap-2 border-t pt-3 print:hidden">
            {version?.status === "pending_approval" && !access?.isApprover && (
              <span className="text-muted-foreground text-sm">Awaiting approval from the schedule approver.</span>
            )}
            {version?.status === "rejected" && (
              <span className="text-destructive text-sm">Rejected{version.decision_comment ? `: ${version.decision_comment}` : ""}.</span>
            )}
            {(version?.status === "sync_failed" || version?.status === "partially_synced") && (
              <span className={version.status === "sync_failed" ? "text-destructive text-sm" : "text-warning text-sm"}>
                {version.status === "sync_failed" ? "Sync failed — no appointments were written." : "Partially synced — some appointments failed."} Open a red
                entry to see why.
              </span>
            )}
          </div>
        ) : null}

        {/* FR-3: bar colour = the job's FSM status (row tint = role). */}
        {!loading && windows && (
          <div className="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] print:hidden">
            <span className="font-medium">Bar colour = FSM status:</span>
            {APPOINTMENT_STATE_ORDER.filter((state) => presentStates.has(state) || HEADLINE_STATES.has(state)).map((state) => (
              <span key={state} className="inline-flex items-center gap-1">
                <span className={cn("size-2.5 rounded-sm", APPOINTMENT_STATE_STYLES[state].dot)} />
                {APPOINTMENT_STATE_LABELS[state]}
              </span>
            ))}
            <span className="inline-flex items-center gap-1">
              <span className="bg-danger size-2.5 rounded-sm" style={{ backgroundImage: SYNC_FAILED_STRIPES }} />
              Sync failed
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="border-border bg-ink/40 dark:bg-ink/25 size-2.5 rounded-sm border border-dashed" />
              Note
            </span>
          </div>
        )}
        </Card>
        {!loading && layout && (
          <BoardNotices
            date={date}
            editable={isEditable}
            noShift={sectionTechnicians.noShift}
            unplaced={isEditable ? unplaced : []}
            offDay={layout.offDay}
            carriedOver={carriedOver}
            onOpenEntry={openEntry}
          />
        )}
        {loading || !windows || !layout || !nightBounds || !dayBounds ? (
          <ScheduleBoardSkeleton />
        ) : (
          // Both shifts stacked: Night Shift on top, Morning Shift underneath
          // (YFI: the board must show both shifts at once, not split into tabs).
          <div className="flex flex-col gap-4 print:hidden">
            <ShiftSection
              title="Night Shift"
              shift="night"
              date={date}
              windows={windows}
              bounds={nightBounds}
              allTechnicians={technicians}
              gridEntryIds={layout.gridEntryIds.night}
              canEditHours={Boolean(access?.canEdit)}
              onSaveHours={(start, end) => saveShiftHours("night", start, end)}
              zoom={zoom}
              fieldVis={fieldVis}
              // Night-shift technicians, those with no shift set, and anyone
              // with a night job today.
              technicians={sectionTechnicians.night}
              pickTechnicians={sectionTechnicians.nightPick}
              hiddenTechIds={hiddenTechIds}
              onToggleHidden={toggleHiddenTech}
              onSetTechsHidden={setTechsHidden}
              roleColors={roleColorById}
              tagsByTechnician={assignments}
              entriesByTechnician={entriesByTechnician}
              leaveByTechnician={leaveByTechnician}
              isEditable={isEditable}
              onAddEntry={(technicianFsmId, slot) => setAddEntryFor({ shift: "night", technicianFsmId, ...slot })}
              roles={roles}
              onRoleChange={handleRoleChange}
              canEditRoles={Boolean(access?.canEdit)}
              onEntryClick={openEntry}
              onEntryCommit={commitEntryChange}
              canReorder={Boolean(access?.canEdit)}
              onReorder={handleReorder}
            />
            <ShiftSection
              title="Morning Shift"
              shift="day"
              date={date}
              windows={windows}
              bounds={dayBounds}
              allTechnicians={technicians}
              gridEntryIds={layout.gridEntryIds.day}
              canEditHours={Boolean(access?.canEdit)}
              onSaveHours={(start, end) => saveShiftHours("day", start, end)}
              zoom={zoom}
              fieldVis={fieldVis}
              technicians={sectionTechnicians.day}
              pickTechnicians={sectionTechnicians.dayPick}
              hiddenTechIds={hiddenTechIds}
              onToggleHidden={toggleHiddenTech}
              onSetTechsHidden={setTechsHidden}
              roleColors={roleColorById}
              tagsByTechnician={assignments}
              entriesByTechnician={entriesByTechnician}
              leaveByTechnician={leaveByTechnician}
              isEditable={isEditable}
              onAddEntry={(technicianFsmId, slot) => setAddEntryFor({ shift: "day", technicianFsmId, ...slot })}
              roles={roles}
              onRoleChange={handleRoleChange}
              canEditRoles={Boolean(access?.canEdit)}
              onEntryClick={openEntry}
              onEntryCommit={commitEntryChange}
              canReorder={Boolean(access?.canEdit)}
              onReorder={handleReorder}
            />
          </div>
        )}

      </div>

      {addEntryFor && version && config && (
        <AddEntryDialog
          scheduleVersionId={version.id}
          date={date}
          shift={addEntryFor.shift}
          config={config}
          defaultStartTime={addEntryFor.startTime}
          defaultEndTime={addEntryFor.endTime}
          defaultTechnicianFsmId={addEntryFor.technicianFsmId}
          technicians={technicians.filter(isListedTechnician)}
          tags={tags}
          assignmentsByTechnician={assignments}
          leaveRecords={leaveRecords}
          onOpenChange={(open) => !open && setAddEntryFor(null)}
          onAdded={() => {
            setAddEntryFor(null);
            loadDay(date, { silent: true });
          }}
          onBookAmc={
            access?.canEdit
              ? (booking) => {
                  setAddEntryFor(null);
                  setAmcBooking({ key: Date.now(), booking });
                }
              : undefined
          }
        />
      )}

      {amcBooking && (
        <LogCallOutDialog
          key={amcBooking.key}
          open
          booking={amcBooking.booking}
          onOpenChange={(open) => !open && setAmcBooking(null)}
          onLogged={() => loadDay(date, { silent: true })}
          onOpenCallOut={(id) => {
            const href = amcEntryHref("call_out", id);
            if (href) window.open(href, "_blank", "noopener");
          }}
        />
      )}

      {/* DEV-393: what is selected, and the one action for all of it. */}
      {pickedIds.length > 0 && (
        <style>{`${pickedIds.map((id) => `[data-entry-id="${id}"]`).join(",")}{outline:2px solid #fff;outline-offset:-2px;filter:saturate(1.25) brightness(1.1)}`}</style>
      )}
      {selectMode && (
        <div
          role="region"
          aria-label="Selected entries"
          className="bg-popover text-popover-foreground fixed bottom-4 left-1/2 z-40 flex w-[calc(100%-2rem)] max-w-2xl -translate-x-1/2 flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border px-4 py-2.5 shadow-lg print:hidden"
        >
          <div className="min-w-0">
            <p className="text-sm font-medium">
              {pickedEntries.length ? `${pickedEntries.length} entr${pickedEntries.length === 1 ? "y" : "ies"} selected` : "Click entries on the board to select them"}
            </p>
            <p className="text-muted-foreground text-xs">Move them to another day or give them a new crew. AMC work moves through AMC.</p>
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-2">
            <Button size="sm" variant="ghost" onClick={clearPicked} disabled={!pickedEntries.length}>
              Clear
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setSelectMode(false);
                clearPicked();
              }}
            >
              Done
            </Button>
            <Button size="sm" onClick={() => setMoveFor(pickedEntries)} disabled={!pickedEntries.length}>
              <CalendarArrowUp className="size-4" />
              Move
            </Button>
          </div>
        </div>
      )}
      {moveFor && (
        <MoveEntriesDialog
          entries={moveFor}
          technicians={technicians.filter(isListedTechnician)}
          currentDate={date}
          onOpenChange={(open) => !open && setMoveFor(null)}
          onMoved={(allMoved) => {
            if (allMoved) {
              clearPicked();
              setSelectMode(false);
            }
            loadDay(date, { silent: true });
          }}
        />
      )}

      {selectedEntry && config && (
        <EntryDetailDialog
          onMove={
            access?.canEdit && !selectedEntry.carried_over
              ? () => {
                  setMoveFor([selectedEntry]);
                  setSelectedEntry(null);
                }
              : undefined
          }
          entry={selectedEntry}
          isEditable={isEditable}
          versionStatus={version?.status ?? null}
          isApprover={Boolean(access?.isApprover)}
          config={config}
          technicians={technicians}
          leaveRecords={leaveRecords}
          scheduleVersionId={version?.id ?? null}
          dayEntries={entries}
          onOpenChange={(open) => !open && setSelectedEntry(null)}
          onChanged={() => {
            setSelectedEntry(null);
            loadDay(date, { silent: true });
          }}
        />
      )}

      {exportOpen && (
        <Dialog open onOpenChange={(o) => !o && setExportOpen(false)}>
          <DialogContent className="w-[calc(100%-2rem)] sm:max-w-sm">
            <DialogHeader>
              <DialogTitle>Export as PDF</DialogTitle>
              {/* Was a loose <p>; as the description it is announced with the
                  dialog and Radix stops warning about a missing one. */}
              <DialogDescription>
                Which shifts to include? The PDF uses your current filters, field choices and visible
                technicians, then downloads.
              </DialogDescription>
            </DialogHeader>
            <div className="flex flex-col gap-2">
              {([
                ["both", "Both shifts"],
                ["day", "Morning shift only"],
                ["night", "Night shift only"],
              ] as [ExportShift, string][]).map(([val, label]) => (
                <Button
                  key={val}
                  variant="outline"
                  className="justify-start"
                  onClick={() => handleExport(val)}
                >
                  <Printer className="size-4" />
                  {label}
                </Button>
              ))}
            </div>
          </DialogContent>
        </Dialog>
      )}

      {submitOpen && version && (
        <SubmitDialog
          scheduleVersionId={version.id}
          date={date}
          onOpenChange={(open) => !open && setSubmitOpen(false)}
          onSubmitted={handleSubmitted}
        />
      )}

      <RejectDialog open={rejectOpen} onOpenChange={setRejectOpen} onConfirm={handleReject} loading={submitting} />

      <ConfirmationAlertDialog
        isOpen={clearOpen}
        onOpenChange={setClearOpen}
        title="Clear the whole day?"
        description={`This removes all ${entries.length} entr${entries.length === 1 ? "y" : "ies"} from this draft for ${date}. Nothing has been sent to FSM yet, so FSM is unaffected. This cannot be undone.`}
        confirmText="Clear schedule"
        variant="destructive"
        loading={submitting}
        onConfirm={handleClear}
      />

      {historyOpen && <HistoryDialog date={date} onOpenChange={setHistoryOpen} />}
    </>
  );
}

// What the board cannot draw, said out loud. An appointment that is simply
// absent reads as "the portal lost it"; these say which ones, and why.
function BoardNotices({
  date,
  editable,
  noShift,
  unplaced,
  offDay,
  carriedOver,
  onOpenEntry,
}: {
  date: string;
  // The day still takes changes (a draft or a draft revision).
  editable: boolean;
  // Active technicians with no shift set, who are on neither grid.
  noShift: TechnicianReference[];
  unplaced: FsmUnplacedAppointment[];
  offDay: ScheduleEntry[];
  carriedOver: ScheduleEntry[];
  onOpenEntry: (entry: ScheduleEntry) => void;
}) {
  const [open, setOpen] = useState(true);
  if (unplaced.length === 0 && offDay.length === 0 && carriedOver.length === 0 && noShift.length === 0) return null;
  const plural = (count: number, one: string, many: string) => (count === 1 ? one : many);
  return (
    <div className="flex flex-col gap-2 print:hidden">
      {noShift.length > 0 && (
        <div className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs">
          <div className="text-warning flex items-center gap-2 font-medium">
            <AlertTriangle className="size-3.5 shrink-0" />
            {noShift.length} {plural(noShift.length, "technician has", "technicians have")} no shift and {plural(noShift.length, "is", "are")} not on the board
          </div>
          <p className="text-muted-foreground mt-1">
            {noShift.map((t) => t.display_name).join(", ")}. Set their shift in Workforce → People to give them a row.
          </p>
        </div>
      )}
      {unplaced.length > 0 && (
        <div className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs">
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            className="text-warning flex w-full items-center gap-2 text-left font-medium"
          >
            <AlertTriangle className="size-3.5 shrink-0" />
            <span className="flex-1">
              {unplaced.length} {plural(unplaced.length, "appointment", "appointments")} booked in Zoho FSM for this
              date {plural(unplaced.length, "is", "are")} not on the board
            </span>
            <ChevronDown className={cn("size-3.5 shrink-0 transition-transform", !open && "-rotate-90")} />
          </button>
          {open && (
            <>
              <ul className="mt-1.5 flex flex-col gap-1">
                {unplaced.map((a) => {
                  const url = fsmRecordUrl("Service_Appointments", a.id);
                  const label = [a.name, a.workOrderName].filter(Boolean).join(" · ") || "Appointment";
                  const when =
                    a.startAt && a.endAt
                      ? formatRange(minutesFromDayStart(a.startAt, date), minutesFromDayStart(a.endAt, date))
                      : null;
                  const why =
                    a.reason === "no_technician"
                      ? "no technician assigned yet"
                      : `assigned to ${a.technicians.length > 0 ? a.technicians.join(", ") : "someone"}, who ${plural(
                        Math.max(1, a.technicians.length),
                        "is",
                        "are",
                      )} not in the technician list`;
                  return (
                    <li key={a.id} className="flex flex-wrap items-baseline gap-x-2">
                      {url ? (
                        <a
                          href={url}
                          target="_blank"
                          rel="noreferrer"
                          className="text-foreground font-medium underline underline-offset-2"
                        >
                          {label}
                        </a>
                      ) : (
                        <span className="text-foreground font-medium">{label}</span>
                      )}
                      {when && <span className="text-muted-foreground tabular-nums">{when}</span>}
                      {a.status && <span className="text-muted-foreground">{a.status}</span>}
                      <span className="text-foreground/80">— {why}</span>
                    </li>
                  );
                })}
              </ul>
              <p className="text-muted-foreground mt-1.5">
                The board has no row to draw them on. Each appears here within about 5 minutes of a technician from
                the technician list being assigned to it in FSM.
              </p>
            </>
          )}
        </div>
      )}

      {offDay.length > 0 && (
        <div className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs">
          <div className="text-warning flex items-center gap-2 font-medium">
            <AlertTriangle className="size-3.5 shrink-0" />
            {offDay.length} {plural(offDay.length, "entry", "entries")} on this day’s list{" "}
            {plural(offDay.length, "is", "are")} timed on another date, so {plural(offDay.length, "it is", "they are")}{" "}
            not drawn
          </div>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {offDay.map((entry) => (
              <button
                key={entry.id}
                type="button"
                onClick={() => onOpenEntry(entry)}
                className="bg-card hover:bg-muted rounded border px-1.5 py-0.5 text-left"
              >
                <span className="font-medium">{entryLabel(entry)}</span>{" "}
                <span className="text-muted-foreground tabular-nums">{formatZonedDateTime(entry.start_at)}</span>
              </button>
            ))}
          </div>
          <p className="text-muted-foreground mt-1.5">
            {editable
              ? "An appointment from Zoho FSM that nobody has edited here is taken off this list by itself the next time the day is re-read (within about 5 minutes) and shows on its own date. Anything else stays until you open it and change its time or remove it."
              : "They stay on this day’s list because the day is no longer a draft. Each shows on its own date."}
          </p>
        </div>
      )}

      {carriedOver.length > 0 && (
        <div className="text-muted-foreground flex items-center gap-2 px-1 text-xs">
          <ChevronsLeft className="size-3.5 shrink-0" />
          {carriedOver.length} {plural(carriedOver.length, "job", "jobs")} from an earlier day{" "}
          {plural(carriedOver.length, "is", "are")} still running on this one:{" "}
          {carriedOver.map((entry) => entryLabel(entry)).join(", ")}. Drawn from the left edge; changed on the day{" "}
          {plural(carriedOver.length, "it starts", "they start")}.
        </div>
      )}
    </div>
  );
}

// The hours a grid shows, and where the team changes its usual hours. A job
// outside the usual hours still widens the grid for that day.
function HoursControl({
  title,
  bounds,
  canEdit,
  onSave,
}: {
  title: string;
  bounds: FittedBounds;
  canEdit: boolean;
  onSave: (start: string, end: string) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [saving, setSaving] = useState(false);
  const usual = formatRange(bounds.configured.start, bounds.configured.end);
  const shown = formatRange(bounds.start, bounds.end);

  const openWith = (next: boolean) => {
    if (next) {
      // A shift that runs past midnight ends after 1440; show its clock time.
      const clock = (minutes: number) => {
        const m = ((minutes % DAY_MINUTES) + DAY_MINUTES) % DAY_MINUTES;
        return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
      };
      setStart(clock(bounds.configured.start));
      setEnd(clock(bounds.configured.end));
    }
    setOpen(next);
  };

  const save = async () => {
    if (!start || !end) return;
    setSaving(true);
    try {
      await onSave(start, end);
      setOpen(false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Couldn’t save the shift hours");
    } finally {
      setSaving(false);
    }
  };

  const label = (
    <>
      <Clock className="size-3.5 shrink-0" />
      <span className="tabular-nums">{shown}</span>
      {bounds.stretched && <span className="text-muted-foreground font-normal"> · widened for today’s jobs</span>}
    </>
  );

  if (!canEdit) {
    return (
      <Hint label={bounds.stretched ? `Usual hours ${usual}. Shown wider today so every job fits.` : `Usual hours ${usual}`}>
        <span
          className="text-muted-foreground flex shrink-0 items-center gap-1.5 text-xs"
        >
          {label}
        </span>
      </Hint>
    );
  }

  return (
    <Popover open={open} onOpenChange={openWith}>
      <Hint label={`Usual hours ${usual}. Click to change the hours this grid shows.`}>
        <PopoverTrigger asChild>
          <button
            type="button"
            className={cn(
              "hover:bg-muted hover:text-foreground flex shrink-0 items-center gap-1.5 rounded px-1.5 py-0.5 text-xs",
              bounds.stretched ? "text-foreground font-medium" : "text-muted-foreground",
            )}
          >
            {label}
            <ChevronDown className="size-3 shrink-0 opacity-70" />
          </button>
        </PopoverTrigger>
      </Hint>
      <PopoverContent align="end" className="w-80">
        <div className="text-sm font-medium">{title} hours</div>
        <p className="text-muted-foreground text-xs">
          The hours this grid shows every day, for everyone. A job outside them still widens the grid on its day.
        </p>
        <div className="grid grid-cols-2 gap-2">
          <label className="flex flex-col gap-1 text-xs">
            From
            <TimeSelect value={start} onChange={setStart} aria-label={`${title} starts`} />
          </label>
          <label className="flex flex-col gap-1 text-xs">
            To
            <TimeSelect value={end} onChange={setEnd} aria-label={`${title} ends`} />
          </label>
        </div>
        {start && end && end <= start && (
          <p className="text-muted-foreground text-xs">
            An end at or before the start means the shift runs past midnight.
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="outline" size="sm" onClick={() => setOpen(false)} disabled={saving}>
            Cancel
          </Button>
          <Button size="sm" onClick={save} disabled={saving || !start || !end}>
            {saving ? "Saving…" : "Save for everyone"}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

const TECH_COL_WIDTH = 224; // px — sticky first column, so it needs a fixed width
// A press that moves less than this is a click, not a drag.
const DRAG_THRESHOLD_PX = 4;
// How long a row's handle must be held before the row lifts, so a stray click
// or a scroll gesture never reorders anything.
const LONG_PRESS_MS = 280;
// Dragging within this distance of the pane's edge scrolls the pane.
const AUTOSCROLL_EDGE_PX = 48;
const AUTOSCROLL_MAX_PX = 18;
const EMPTY_ENTRIES: ScheduleEntry[] = [];
const EMPTY_TAGS: TechnicianTag[] = [];

// `extended`: an hour the grid only shows today because a job reaches into it.
type HourCell = { start: number; end: number; leftPct: number; widthPct: number; extended: boolean };

type SlotSelection = { startTime: string; endTime: string };

// How a job sits in one grid. Its times are minutes from the board's
// midnight; `clippedStart` / `clippedEnd` say it runs on beyond what this
// grid shows.
type Placement = BarPlacement & { allDay: boolean };

type PlacedEntry = { entry: ScheduleEntry; placed: Placement };

// An appointment being moved (body) or stretched (right edge). Only snapped
// values live here, so the board re-renders once per 30-minute step or row
// change -- never per pixel.
type EntryDrag = {
  entry: ScheduleEntry;
  mode: "move" | "resize";
  sourceTech: string;
  targetTech: string;
  origStartMin: number;
  origEndMin: number;
  startMin: number;
  endMin: number;
  blockedReason: string | null;
  // Ctrl held: copy a note / add the technician, instead of moving.
  copy: boolean;
};

// A technician row, or a selected block of rows, being dragged to a new position.
type RowDrag = {
  techIds: string[];
  fromIndex: number;
  insertIndex: number; // the boundary (0..n) the row would drop at
  boundaryTop: number; // px within the rows wrapper
  rowHeight: number;
};

type EntryDragCommit = {
  entry: ScheduleEntry;
  sourceTech: string;
  targetTech: string;
  startMin: number;
  endMin: number;
  origStartMin: number;
  origEndMin: number;
  timeChanged: boolean;
  techChanged: boolean;
  copy: boolean;
};

function formatDuration(minutes: number) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `${m}m`;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

// Left/width percentages for a time range: never runs off the right edge and
// keeps a clickable minimum width.
function spanPct(startMin: number, endMin: number, bounds: Bounds) {
  return spanPercent(startMin, endMin, bounds);
}

// How an entry sits in one grid, or null when none of it is in there.
//
// A row draws every job of its technician, in the grid of that technician's
// shift; the grid's hours are fitted to them, so only midnight clips a bar.
// The board used to draw only the jobs filed under the grid's own shift,
// which is how a 05:00 - 17:00 job vanished: filed under Night by its start
// time, and absent from the Morning grid where its technicians' rows were
// (AP-3869).
function placeEntry(entry: ScheduleEntry, bounds: Bounds, date: string): Placement | null {
  const range = entryRange(entry, date);
  // All-Day appointments have no time -- they span the whole row.
  if (entry.fsm_schedule_type === "All Day") {
    if (entry.carried_over) return null;
    return {
      ...range,
      visibleStart: bounds.start,
      visibleEnd: bounds.end,
      clippedStart: false,
      clippedEnd: false,
      allDay: true,
      leftPct: 0,
      widthPct: 100,
    };
  }
  const placed = placeRange(range, bounds);
  return placed ? { ...placed, allDay: false } : null;
}

// A technician's bars in one grid.
function placeRowEntries(entries: ScheduleEntry[], bounds: Bounds, date: string): PlacedEntry[] {
  const out: PlacedEntry[] = [];
  entries.forEach((entry) => {
    const placed = placeEntry(entry, bounds, date);
    if (placed) out.push({ entry, placed });
  });
  return out;
}

// Assign each of a technician's entries to a vertical lane so overlapping
// appointments stack under one another and are all visible (YFI v1.5 on
// N-7), instead of one hiding another.
function laneLayout(rowEntries: ScheduleEntry[]) {
  const sorted = [...rowEntries].sort((a, b) => new Date(a.start_at).getTime() - new Date(b.start_at).getTime());
  const laneEnds: number[] = [];
  const laneOf = new Map<string, number>();
  for (const e of sorted) {
    const s = new Date(e.start_at).getTime();
    const en = new Date(e.end_at).getTime();
    let lane = laneEnds.findIndex((end) => end <= s);
    if (lane === -1) {
      lane = laneEnds.length;
      laneEnds.push(en);
    } else {
      laneEnds[lane] = en;
    }
    laneOf.set(e.id, lane);
  }
  return { laneOf, laneCount: Math.max(1, laneEnds.length) };
}

// The lane a dropped range would sit in: the first lane with nothing
// overlapping it, or a new lane underneath (the row grows to make room).
function laneForRange(
  rowEntries: ScheduleEntry[],
  laneOf: Map<string, number>,
  laneCount: number,
  range: { startMin: number; endMin: number; ignoreId: string },
  date: string,
) {
  for (let lane = 0; lane < laneCount; lane += 1) {
    const clash = rowEntries.some((e) => {
      if (e.id === range.ignoreId || laneOf.get(e.id) !== lane) return false;
      const taken = entryRange(e, date);
      return taken.startMin < range.endMin && taken.endMin > range.startMin;
    });
    if (!clash) return lane;
  }
  return laneCount;
}

// E3: which text lines a bar shows, driven by the eye menu.
function entryText(entry: ScheduleEntry, fieldVis: FieldVis, allDay: boolean) {
  const label = entryLabel(entry);
  if (entry.entry_type === "free_text") return { primaryText: label, secondaryText: "" };
  const addr = entry.address || entry.client_name || "";
  const parts: string[] = [];
  if (fieldVis.ids) parts.push(label);
  if (fieldVis.address && addr) parts.push(addr);
  if (allDay && parts.length < 2) parts.push("All Day");
  if (parts.length === 0) parts.push(label);
  return { primaryText: parts[0], secondaryText: parts[1] ?? "" };
}

function ShiftSection({
  title,
  shift,
  date,
  windows,
  bounds,
  allTechnicians,
  gridEntryIds,
  canEditHours,
  onSaveHours,
  zoom,
  fieldVis,
  technicians,
  pickTechnicians,
  hiddenTechIds,
  onToggleHidden,
  onSetTechsHidden,
  roleColors,
  tagsByTechnician,
  entriesByTechnician,
  leaveByTechnician,
  isEditable,
  onAddEntry,
  onEntryClick,
  onEntryCommit,
  roles,
  onRoleChange,
  canEditRoles,
  canReorder,
  onReorder,
}: {
  title: string;
  shift: ShiftType;
  // The day on the board; every time in the grid is minutes from its midnight.
  date: string;
  windows: ShiftWindows;
  // This grid's hours today: its usual hours, stretched to fit its rows' jobs.
  bounds: FittedBounds;
  // Everyone on the board, for naming a drop target in the other grid.
  allTechnicians: TechnicianReference[];
  // The jobs drawn in this grid: every job of its rows that is on this day.
  gridEntryIds: Set<string>;
  // The usual hours are set on the board, for everyone, by users who may edit.
  canEditHours: boolean;
  onSaveHours: (start: string, end: string) => Promise<void>;
  zoom: number;
  fieldVis: FieldVis;
  technicians: TechnicianReference[];
  // Every active technician for this shift (incl. hidden) — the picker list.
  pickTechnicians: TechnicianReference[];
  hiddenTechIds: Set<string>;
  onToggleHidden: (id: string) => void;
  onSetTechsHidden: (ids: string[], hidden: boolean) => void;
  roleColors: Map<string, string>;
  tagsByTechnician: Record<string, TechnicianTag[]>;
  entriesByTechnician: Map<string, ScheduleEntry[]>;
  leaveByTechnician: Map<string, LeaveRecord>;
  isEditable: boolean;
  onAddEntry: (technicianFsmId: string, slot?: SlotSelection) => void;
  onEntryClick: (entry: ScheduleEntry) => void;
  onEntryCommit: (commit: EntryDragCommit) => void;
  roles: TechnicianRole[];
  onRoleChange: (technicianFsmId: string, roleId: string | null) => void;
  canEditRoles: boolean;
  canReorder: boolean;
  // `sectionIds` is this section's displayed order; `techIds` the row or block
  // being moved, in its current order; `toIndex` where it lands among the rest.
  onReorder: (sectionIds: string[], techIds: string[], toIndex: number) => void;
}) {
  const span = bounds.end - bounds.start || 1;

  // FR-1: which technician row is editing its role inline (by fsm_resource_id).
  const [editingRoleFor, setEditingRoleFor] = useState<string | null>(null);
  const [entryDrag, setEntryDrag] = useState<EntryDrag | null>(null);
  const [rowDrag, setRowDrag] = useState<RowDrag | null>(null);
  // FR-13: rows ticked to be moved together. Cleared when the day changes.
  const [selectedRows, setSelectedRows] = useState<Set<string>>(() => new Set());
  const selectAnchor = useRef<string | null>(null);
  useEffect(() => {
    setSelectedRows(new Set());
    selectAnchor.current = null;
  }, [date]);
  // The row just dropped, briefly highlighted so the eye can find where it went.
  const [flashTech, setFlashTech] = useState<string | null>(null);
  // Each shift can be folded away, and stays that way between visits.
  const collapseKey = `yfi.scheduling.collapsed.${shift}`;
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => {
    setCollapsed(window.localStorage.getItem(collapseKey) === "1");
  }, [collapseKey]);
  const toggleCollapsed = () =>
    setCollapsed((prev) => {
      window.localStorage.setItem(collapseKey, prev ? "0" : "1");
      return !prev;
    });
  // What a folded shift still tells you.
  const shiftEntryCount = useMemo(() => {
    const ids = new Set<string>();
    technicians.forEach((t) =>
      (entriesByTechnician.get(t.fsm_resource_id) ?? []).forEach((e) => {
        if (gridEntryIds.has(e.id)) ids.add(e.id);
      }),
    );
    return ids.size;
  }, [technicians, entriesByTechnician, gridEntryIds]);

  const paneRef = useRef<HTMLDivElement>(null);
  const rowsRef = useRef<HTMLDivElement>(null);
  const pillRef = useRef<HTMLDivElement>(null);
  const rowGhostRef = useRef<HTMLDivElement>(null);
  const pointerRef = useRef({ x: 0, y: 0 });

  // Pointer handlers are created once, so memoised rows don't re-render every
  // time this section does; they read current props through this ref.
  const latest = useRef({
    bounds,
    span,
    date,
    isEditable,
    canReorder,
    selectedRows,
    technicians,
    allTechnicians,
    leaveByTechnician,
    onEntryClick,
    onEntryCommit,
    onReorder,
    onAddEntry,
    onRoleChange,
  });
  useLayoutEffect(() => {
    latest.current = {
      bounds,
      span,
      date,
      isEditable,
      canReorder,
      selectedRows,
      technicians,
      allTechnicians,
      leaveByTechnician,
      onEntryClick,
      onEntryCommit,
      onReorder,
      onAddEntry,
      onRoleChange,
    };
  });

  // Explicit percentage widths (rather than flex-1) so the frozen header
  // cells and the body gridlines stay aligned even when the shift window
  // is not a whole number of hours.
  const hourCells: HourCell[] = useMemo(() => {
    const cells: HourCell[] = [];
    for (let m = Math.floor(bounds.start / 60) * 60; m < bounds.end; m += 60) {
      const start = Math.max(m, bounds.start);
      const end = Math.min(m + 60, bounds.end);
      cells.push({
        start,
        end,
        leftPct: ((start - bounds.start) / span) * 100,
        widthPct: ((end - start) / span) * 100,
        extended: start < bounds.configured.start || start >= bounds.configured.end,
      });
    }
    return cells;
  }, [bounds, span]);

  // Zoom above 100% stretches the time track horizontally and grows the
  // lanes; below 100% the track stays full-width but lanes get compact, so a
  // whole shift fits with less scrolling (YFI v1.5).
  const trackWidthPct = zoom < 1 ? 100 : 100 * zoom;
  // Give each hour column a comfortable minimum width so entry text and the
  // address line fit, scrolling horizontally when the shift is wider than the
  // pane (YFI: wider time columns). Scales with zoom.
  const MIN_HOUR_PX = 120;
  const trackMinPx = TECH_COL_WIDTH + hourCells.length * MIN_HOUR_PX * zoom;
  const laneHeight = Math.round((zoom < 1 ? 40 : 52) * (zoom < 1 ? zoom + 0.35 : 1 + (zoom - 1) * 0.3));

  // The floating label next to the cursor while dragging a bar. Positioned
  // straight on the DOM so following the pointer costs no re-render.
  const positionPill = useCallback(() => {
    const pill = pillRef.current;
    if (!pill) return;
    const { x, y } = pointerRef.current;
    const width = pill.offsetWidth;
    const left = x + 16 + width > window.innerWidth - 8 ? x - 16 - width : x + 16;
    pill.style.transform = `translate3d(${Math.max(8, left)}px, ${y + 18}px, 0)`;
  }, []);
  useLayoutEffect(() => {
    if (entryDrag) positionPill();
  }, [entryDrag, positionPill]);

  // Scrolls the pane while the pointer rests near its edge during a drag, and
  // re-runs `onScrolled` so the drop target keeps up. Returns a stop function.
  const startAutoScroll = useCallback((axis: "both" | "y", onScrolled: () => void) => {
    let raf = 0;
    const speed = (depth: number) =>
      Math.min(AUTOSCROLL_MAX_PX, Math.ceil((depth / AUTOSCROLL_EDGE_PX) * AUTOSCROLL_MAX_PX));
    const tick = () => {
      const pane = paneRef.current;
      if (pane) {
        const r = pane.getBoundingClientRect();
        const { x, y } = pointerRef.current;
        let dx = 0;
        let dy = 0;
        if (y < r.top + AUTOSCROLL_EDGE_PX) dy = -speed(r.top + AUTOSCROLL_EDGE_PX - y);
        else if (y > r.bottom - AUTOSCROLL_EDGE_PX) dy = speed(y - (r.bottom - AUTOSCROLL_EDGE_PX));
        if (axis === "both") {
          const trackLeft = r.left + TECH_COL_WIDTH;
          if (x >= trackLeft - 8 && x < trackLeft + AUTOSCROLL_EDGE_PX) dx = -speed(trackLeft + AUTOSCROLL_EDGE_PX - x);
          else if (x > r.right - AUTOSCROLL_EDGE_PX) dx = speed(x - (r.right - AUTOSCROLL_EDGE_PX));
        }
        if (dx || dy) {
          const beforeLeft = pane.scrollLeft;
          const beforeTop = pane.scrollTop;
          pane.scrollBy(dx, dy);
          if (pane.scrollLeft !== beforeLeft || pane.scrollTop !== beforeTop) onScrolled();
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);

  // FR-5: press on a bar to drag it. Sideways changes the time (30-minute
  // snap, clamped inside the grid); up/down onto another row reassigns it;
  // the right edge stretches the end time. A press that barely moves is a
  // click and opens the detail. On release the change is handed to the
  // dashboard, which updates the board at once and saves in the background.
  //
  // A bar is only dragged where it is drawn whole. One that runs on beyond
  // this grid is moved in the grid that shows all of it, or from its detail;
  // dragging the visible part would be guessing at the rest.
  const beginEntryDrag = useCallback(
    (
      e: ReactPointerEvent<HTMLElement>,
      entry: ScheduleEntry,
      placed: Placement,
      sourceTech: string,
      mode: "move" | "resize",
    ) => {
      if (e.button !== 0) return;
      if (mode === "resize") e.stopPropagation(); // don't also start a move
      const canDrag =
        latest.current.isEditable &&
        !placed.allDay &&
        !entry.carried_over &&
        /* DEV-489: AMC work is moved in AMC (service window, crew checks); it does not drag here. */
        !entry.amc_kind &&
        !placed.clippedEnd &&
        (mode === "resize" || !placed.clippedStart);
      const track = (e.currentTarget as HTMLElement).closest<HTMLElement>("[data-track]");
      const minPerPx = latest.current.span / (track?.clientWidth || 1);
      const startX = e.clientX;
      const startY = e.clientY;
      const startScrollLeft = paneRef.current?.scrollLeft ?? 0;
      const duration = Math.max(TIME_STEP_MINUTES, placed.endMin - placed.startMin);
      pointerRef.current = { x: startX, y: startY };
      let started = false;
      let current: EntryDrag | null = null;
      let stopScroll: (() => void) | null = null;
      // Ctrl (or Cmd) at any point of the drag means copy (FR-14).
      let copyHeld = e.ctrlKey || e.metaKey;

      // Any technician row on the board is a drop target, in this grid or the
      // other one, so a morning appointment can be given to a night technician.
      const rowAt = (x: number, y: number) => {
        const row = (document.elementFromPoint(x, y) as HTMLElement | null)?.closest<HTMLElement>("[data-tech-fsm]");
        return row?.dataset.techFsm ?? null;
      };

      const compute = (): EntryDrag => {
        const { bounds: b, leaveByTechnician: leaveMap, allTechnicians: techs } = latest.current;
        const { x, y } = pointerRef.current;
        const scrolled = (paneRef.current?.scrollLeft ?? startScrollLeft) - startScrollLeft;
        const delta = Math.round(((x - startX + scrolled) * minPerPx) / TIME_STEP_MINUTES) * TIME_STEP_MINUTES;
        const copy = mode === "move" && copyHeld;
        const base = { entry, mode, sourceTech, origStartMin: placed.startMin, origEndMin: placed.endMin, copy };

        if (mode === "resize") {
          const endMin = Math.max(
            Math.max(placed.startMin, b.start) + TIME_STEP_MINUTES,
            Math.min(placed.endMin + delta, b.end),
          );
          return { ...base, targetTech: sourceTech, startMin: placed.startMin, endMin, blockedReason: null };
        }

        // Adding a technician to an appointment never moves it: the time is
        // shared by everyone on it, so the preview and the leave check use the
        // appointment's own time.
        const holdTime = copy && entry.entry_type !== "free_text";
        const startMin = holdTime
          ? placed.startMin
          : Math.max(b.start, Math.min(placed.startMin + delta, b.end - duration));
        const endMin = holdTime ? placed.endMin : startMin + duration;
        const targetTech = rowAt(x, y) ?? current?.targetTech ?? sourceTech;
        let blockedReason: string | null = null;
        const leave = targetTech !== sourceTech ? leaveMap.get(targetTech) : undefined;
        if (leave) {
          const s = new Date(isoAtZonedMinutes(latest.current.date, startMin)).getTime();
          const en = new Date(isoAtZonedMinutes(latest.current.date, endMin)).getTime();
          if (new Date(leave.start_at).getTime() < en && new Date(leave.end_at).getTime() > s) {
            const name = techs.find((t) => t.fsm_resource_id === targetTech)?.display_name ?? "This technician";
            blockedReason = `${name} is on leave (${leave.leave_type}) at that time`;
          }
        }
        return { ...base, targetTech, startMin, endMin, blockedReason };
      };

      const update = () => {
        positionPill();
        const next = compute();
        if (
          !current ||
          next.startMin !== current.startMin ||
          next.endMin !== current.endMin ||
          next.targetTech !== current.targetTech ||
          next.blockedReason !== current.blockedReason ||
          next.copy !== current.copy
        ) {
          current = next;
          setEntryDrag(next);
        }
      };

      const cleanup = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
        window.removeEventListener("keydown", onKey);
        window.removeEventListener("keyup", onKey);
        stopScroll?.();
        document.body.style.removeProperty("cursor");
        document.body.style.removeProperty("user-select");
      };

      const onMove = (ev: PointerEvent) => {
        pointerRef.current = { x: ev.clientX, y: ev.clientY };
        copyHeld = ev.ctrlKey || ev.metaKey;
        if (!started) {
          if (!canDrag) return;
          if (Math.abs(ev.clientX - startX) < DRAG_THRESHOLD_PX && Math.abs(ev.clientY - startY) < DRAG_THRESHOLD_PX) {
            return;
          }
          started = true;
          document.body.style.cursor = mode === "resize" ? "ew-resize" : "grabbing";
          document.body.style.userSelect = "none";
          stopScroll = startAutoScroll("both", update);
        }
        update();
      };

      const onUp = () => {
        cleanup();
        if (!started) {
          latest.current.onEntryClick(entry); // barely moved → a click
          return;
        }
        const final = current;
        setEntryDrag(null);
        if (!final) return;
        const timeChanged = final.startMin !== final.origStartMin || final.endMin !== final.origEndMin;
        const techChanged = final.targetTech !== final.sourceTech;
        // A copy of an appointment only ever adds a technician; a copy of a
        // note needs somewhere new to land.
        const copy = final.copy && (entry.entry_type === "free_text" ? timeChanged || techChanged : techChanged);
        if (!copy && !timeChanged && !techChanged) return;
        if (final.copy && !copy) {
          toast.info(
            entry.entry_type === "free_text"
              ? "Drop the copy on another technician or at another time"
              : "Drop on another technician to add them to the appointment",
          );
          return;
        }
        if (final.blockedReason) {
          toast.error(final.blockedReason);
          return;
        }
        latest.current.onEntryCommit({
          entry,
          sourceTech,
          targetTech: final.targetTech,
          startMin: final.startMin,
          endMin: final.endMin,
          origStartMin: final.origStartMin,
          origEndMin: final.origEndMin,
          timeChanged,
          techChanged,
          copy,
        });
      };

      const onCancel = () => {
        cleanup();
        setEntryDrag(null);
      };
      // Escape drops the drag without changing anything; Ctrl toggles copy.
      const onKey = (ev: KeyboardEvent) => {
        if (ev.key === "Control" || ev.key === "Meta") {
          copyHeld = ev.type === "keydown";
          if (started) update();
          return;
        }
        if (ev.key !== "Escape" || !started) return;
        cleanup();
        setEntryDrag(null);
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onCancel);
      window.addEventListener("keydown", onKey);
      window.addEventListener("keyup", onKey);
    },
    [positionPill, startAutoScroll],
  );

  const flashRow = useCallback((techId: string) => {
    setFlashTech(techId);
    window.setTimeout(() => setFlashTech((t) => (t === techId ? null : t)), 1200);
  }, []);

  // FR-13: tick rows to move them together. Ctrl-click adds one, Shift-click a
  // range from the last tick, a plain click toggles one.
  const selectRow = useCallback((e: ReactMouseEvent<HTMLElement>, techId: string) => {
    const ids = latest.current.technicians.map((t) => t.fsm_resource_id);
    setSelectedRows((prev) => {
      const next = new Set(prev);
      if (e.shiftKey && selectAnchor.current && ids.includes(selectAnchor.current)) {
        const a = ids.indexOf(selectAnchor.current);
        const b = ids.indexOf(techId);
        ids.slice(Math.min(a, b), Math.max(a, b) + 1).forEach((id) => next.add(id));
        return next;
      }
      if (next.has(techId)) next.delete(techId);
      else next.add(techId);
      selectAnchor.current = techId;
      return next;
    });
  }, []);
  const clearSelection = useCallback(() => {
    setSelectedRows(new Set());
    selectAnchor.current = null;
  }, []);

  // The rows a press on `techId` moves: the selected block when the row is
  // part of it, otherwise that row alone, in the order they are shown.
  const blockFor = (techId: string) => {
    const { selectedRows: sel, technicians: techs } = latest.current;
    if (sel.has(techId) && sel.size > 1) return techs.map((t) => t.fsm_resource_id).filter((id) => sel.has(id));
    return [techId];
  };

  // Team-arranged rows: press and hold a row's handle, then drag it up or down.
  // The row (or the selected block) lifts and follows the pointer, a line shows
  // where it will land, and releasing saves the new order for this day.
  const beginRowPress = useCallback(
    (e: ReactPointerEvent<HTMLElement>, techId: string) => {
      if (e.button !== 0 || !latest.current.canReorder) return;
      const block = blockFor(techId);
      const blockSet = new Set(block);
      e.preventDefault(); // no text selection while holding...
      const grip = e.currentTarget as HTMLElement;
      // ...but do select the handle, so ↑ / ↓ move the row after a click.
      grip.focus({ preventScroll: true });
      // With a mouse, dragging the handle is unambiguous, so it starts as soon
      // as the pointer moves. On touch the hold is required, so scrolling the
      // board with a finger never reorders anything.
      const isMouse = e.pointerType === "mouse";
      const startX = e.clientX;
      const startY = e.clientY;
      pointerRef.current = { x: startX, y: startY };
      grip.dataset.pressing = "true";

      let dragging = false;
      let cancelled = false;
      let ids: string[] = [];
      let geometry: { top: number; height: number }[] = [];
      let fromIndex = -1;
      let insertIndex = -1;
      let grabOffset = 0;
      let stopScroll: (() => void) | null = null;

      const positionGhost = () => {
        const ghost = rowGhostRef.current;
        const wrap = rowsRef.current;
        const pane = paneRef.current;
        if (!ghost || !wrap || !pane) return;
        const top = pointerRef.current.y - wrap.getBoundingClientRect().top - grabOffset;
        ghost.style.transform = `translate3d(${pane.scrollLeft}px, ${top}px, 0)`;
      };

      const update = () => {
        positionGhost();
        const wrap = rowsRef.current;
        if (!wrap || geometry.length === 0) return;
        const y = pointerRef.current.y - wrap.getBoundingClientRect().top;
        let idx = geometry.findIndex((g) => y < g.top + g.height / 2);
        if (idx === -1) idx = geometry.length;
        if (idx === insertIndex) return;
        insertIndex = idx;
        const last = geometry[geometry.length - 1];
        setRowDrag({
          techIds: block,
          fromIndex,
          insertIndex: idx,
          boundaryTop: idx < geometry.length ? geometry[idx].top : last.top + last.height,
          rowHeight: geometry[fromIndex].height,
        });
      };

      const lift = () => {
        const wrap = rowsRef.current;
        if (!wrap || cancelled) return;
        const rows = Array.from(wrap.querySelectorAll<HTMLElement>(":scope > [data-tech-fsm]"));
        ids = rows.map((r) => r.dataset.techFsm ?? "");
        fromIndex = ids.indexOf(techId);
        if (fromIndex === -1) return;
        geometry = rows.map((r) => ({ top: r.offsetTop, height: r.offsetHeight }));
        grabOffset = startY - rows[fromIndex].getBoundingClientRect().top;
        dragging = true;
        delete grip.dataset.pressing;
        document.body.style.cursor = "grabbing";
        document.body.style.userSelect = "none";
        navigator.vibrate?.(10); // a small tick on touch devices
        update();
        stopScroll = startAutoScroll("y", update);
      };
      const timer = window.setTimeout(lift, LONG_PRESS_MS);

      const cleanup = () => {
        window.clearTimeout(timer);
        delete grip.dataset.pressing;
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
        window.removeEventListener("keydown", onKey);
        stopScroll?.();
        document.body.style.removeProperty("cursor");
        document.body.style.removeProperty("user-select");
      };

      const onMove = (ev: PointerEvent) => {
        pointerRef.current = { x: ev.clientX, y: ev.clientY };
        if (dragging) {
          update();
          return;
        }
        const distance = Math.hypot(ev.clientX - startX, ev.clientY - startY);
        if (isMouse && distance > DRAG_THRESHOLD_PX) {
          window.clearTimeout(timer);
          lift();
        } else if (!isMouse && distance > 8) {
          // A finger moved before the hold completed: a scroll, not a reorder.
          cancelled = true;
          cleanup();
        }
      };

      const onUp = () => {
        cleanup();
        if (!dragging) {
          if (!cancelled) {
            toast.info("Row selected — use ↑ / ↓ to move it, or drag the handle.", { id: "row-reorder-hint" });
          }
          return;
        }
        setRowDrag(null);
        // Where the block lands among the rows that are not part of it.
        const to = ids.slice(0, insertIndex).filter((id) => !blockSet.has(id)).length;
        const wasAt = ids.findIndex((id) => blockSet.has(id));
        const contiguous = block.every((id, i) => ids[wasAt + i] === id);
        if (contiguous && to === wasAt) return;
        latest.current.onReorder(ids, block, to);
        flashRow(techId);
      };

      const onCancel = () => {
        cleanup();
        if (dragging) setRowDrag(null);
      };
      const onKey = (ev: KeyboardEvent) => {
        if (ev.key !== "Escape") return;
        cleanup();
        if (dragging) setRowDrag(null);
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onCancel);
      window.addEventListener("keydown", onKey);
    },
    [startAutoScroll, flashRow],
  );

  // Keyboard alternative: focus a row's handle and use ↑ / ↓. Escape clears
  // the selection.
  const moveRowByKey = useCallback(
    (e: ReactKeyboardEvent<HTMLElement>, techId: string) => {
      if (e.key === "Escape") {
        clearSelection();
        return;
      }
      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
      e.preventDefault();
      const ids = latest.current.technicians.map((t) => t.fsm_resource_id);
      const block = blockFor(techId);
      const blockSet = new Set(block);
      const rest = ids.filter((id) => !blockSet.has(id));
      const first = ids.findIndex((id) => blockSet.has(id));
      const at = ids.slice(0, first).filter((id) => !blockSet.has(id)).length;
      const to = e.key === "ArrowUp" ? at - 1 : at + 1;
      if (first === -1 || to < 0 || to > rest.length) return;
      latest.current.onReorder(ids, block, to);
      flashRow(techId);
      // The row re-renders in its new place; keep focus on its handle.
      requestAnimationFrame(() =>
        rowsRef.current?.querySelector<HTMLElement>(`[data-grip="${CSS.escape(techId)}"]`)?.focus(),
      );
    },
    [flashRow, clearSelection],
  );

  const addEntry = useCallback(
    (techId: string, slot?: SlotSelection) => latest.current.onAddEntry(techId, slot),
    [],
  );
  const clickEntry = useCallback((entry: ScheduleEntry) => latest.current.onEntryClick(entry), []);
  const changeRole = useCallback(
    (techId: string, roleId: string | null) => latest.current.onRoleChange(techId, roleId),
    [],
  );

  const nameOf = (techId: string) =>
    allTechnicians.find((t) => t.fsm_resource_id === techId)?.display_name ?? "another technician";
  const dragTimeChanged = entryDrag
    ? entryDrag.startMin !== entryDrag.origStartMin || entryDrag.endMin !== entryDrag.origEndMin
    : false;
  const dragTechChanged = entryDrag ? entryDrag.targetTech !== entryDrag.sourceTech : false;
  const dragBand = entryDrag ? spanPct(entryDrag.startMin, entryDrag.endMin, bounds) : null;
  const rowDragTech = rowDrag ? (technicians.find((t) => t.fsm_resource_id === rowDrag.techIds[0]) ?? null) : null;
  const rowDragCount = rowDrag?.techIds.length ?? 0;
  const showInsertLine =
    rowDrag !== null &&
    (rowDragCount > 1 || (rowDrag.insertIndex !== rowDrag.fromIndex && rowDrag.insertIndex !== rowDrag.fromIndex + 1));
  const selectedCount = selectedRows.size;

  return (
    <div className="bg-card overflow-hidden rounded-xl border">
      <div
        className={cn(
          "bg-muted/50 flex items-center justify-between gap-2 px-3 py-1.5",
          !collapsed && "border-b",
        )}
      >
        <Hint label={collapsed ? `Show the ${title}` : `Hide the ${title}`}>
          <button
            type="button"
            onClick={toggleCollapsed}
            aria-expanded={!collapsed}
            className="hover:text-primary -ml-1 flex min-w-0 items-center gap-1.5 rounded px-1 py-0.5 text-left"
          >
            <ChevronDown className={cn("size-4 shrink-0 transition-transform", collapsed && "-rotate-90")} />
            <span className="shrink-0 text-sm font-semibold whitespace-nowrap">{title}</span>
            <span className="text-muted-foreground truncate text-xs font-normal">
              {technicians.length} technician{technicians.length === 1 ? "" : "s"} · {shiftEntryCount} appointment
              {shiftEntryCount === 1 ? "" : "s"}
            </span>
          </button>
        </Hint>
        <div className="flex min-w-0 items-center gap-3">
          {!collapsed && selectedCount > 0 && (
            <span className="bg-primary/10 text-primary flex shrink-0 items-center gap-2 rounded px-2 py-0.5 text-[11px] font-medium">
              {selectedCount} row{selectedCount === 1 ? "" : "s"} selected · drag any of them to move all
              <button type="button" onClick={clearSelection} className="underline underline-offset-2">
                Clear
              </button>
            </span>
          )}
          {!collapsed && (isEditable || canReorder) && (
            <span className="text-muted-foreground hidden truncate text-[11px] xl:inline">
              {[
                isEditable && "Drag a bar to move or reassign it (hold Ctrl to copy a note or add a technician), or its right edge to change its length",
                canReorder && "tick rows and drag ⠿ to reorder them",
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          )}
          <HoursControl title={title} bounds={bounds} canEdit={canEditHours} onSave={onSaveHours} />
        </div>
      </div>

      {/* Scroll pane: the hour row is frozen at the top (Excel-style) and the
          technician column is frozen at the left, both inside this pane. */}
      <div ref={paneRef} className={cn("max-h-[65vh] overflow-auto print:overflow-visible", collapsed && "hidden")}>
        <div style={{ width: `${trackWidthPct}%`, minWidth: `max(100%, ${Math.round(trackMinPx)}px)` }}>
          <div className="bg-card sticky top-0 z-40 flex border-b">
            <div
              className="bg-card sticky left-0 z-50 flex shrink-0 items-center justify-between gap-1 border-r px-2 py-1.5"
              style={{ width: TECH_COL_WIDTH }}
            >
              <span className="text-muted-foreground text-xs font-medium">Technician</span>
              {/* S1: show / hide this shift's technicians. */}
              <TechnicianPicker
                title={title}
                technicians={pickTechnicians}
                hiddenIds={hiddenTechIds}
                onToggle={onToggleHidden}
                onSetHidden={onSetTechsHidden}
              />
            </div>
            <div className="relative min-w-0 flex-1">
              {hourCells.map((cell) => (
                <Hint key={cell.start} label={cell.extended ? `Outside the usual ${title.toLowerCase()} hours` : undefined}>
                  <div
                    // inset-y-0 + items-center so the hour sits on the same
                    // baseline as the "Technician" label in the frozen column;
                    // pinned to top-0 it rode ~9px high above it.
                    className={cn(
                      "text-muted-foreground absolute inset-y-0 flex items-center border-l px-1.5 text-[11px] tabular-nums",
                      // An hour outside the shift's usual window, shown for today's jobs.
                      cell.extended && "bg-muted/70 italic",
                    )}
                    style={{ left: `${cell.leftPct}%`, width: `${cell.widthPct}%` }}
                  >
                    {formatHourLabel(cell.start)}
                  </div>
                </Hint>
              ))}
              {/* While a bar is dragged, the hour row marks the time it would take. */}
              {dragBand && (
                <div
                  className="border-primary bg-primary/15 pointer-events-none absolute inset-y-0 z-10 border-x-2"
                  style={{
                    left: `${dragBand.leftPct}%`,
                    width: `${dragBand.widthPct}%`,
                    transition: "left 90ms ease-out, width 90ms ease-out",
                  }}
                />
              )}
              {/* Spacer giving the absolutely-positioned labels their height. */}
              <div className="py-1.5 text-[11px] leading-none">&nbsp;</div>
            </div>
          </div>

          {technicians.length === 0 ? (
            <div className="text-muted-foreground p-4 text-center text-sm">
              {pickTechnicians.length === 0
                ? `No technician is on the ${title.toLowerCase()}. A technician's shift is set in Workforce → People.`
                : "No technicians match the current filters."}
            </div>
          ) : (
            <div ref={rowsRef} className="relative">
              {technicians.map((technician) => {
                const id = technician.fsm_resource_id;
                const involved =
                  entryDrag && (entryDrag.sourceTech === id || entryDrag.targetTech === id) ? entryDrag : null;
                return (
                  <TechnicianRow
                    key={id}
                    technician={technician}
                    entries={entriesByTechnician.get(id) ?? EMPTY_ENTRIES}
                    shift={shift}
                    date={date}
                    windows={windows}
                    leave={leaveByTechnician.get(id)}
                    tags={tagsByTechnician[id] ?? EMPTY_TAGS}
                    roleColor={technician.role_id ? (roleColors.get(technician.role_id) ?? null) : null}
                    fieldVis={fieldVis}
                    hourCells={hourCells}
                    bounds={bounds}
                    laneHeight={laneHeight}
                    isEditable={isEditable}
                    canEditRoles={canEditRoles}
                    canReorder={canReorder}
                    isEditingRole={editingRoleFor === id}
                    roles={roles}
                    drag={involved}
                    isRowDragSource={rowDrag?.techIds.includes(id) ?? false}
                    selected={selectedRows.has(id)}
                    onSelectRow={selectRow}
                    flash={flashTech === id}
                    onAddEntry={addEntry}
                    onEntryClick={clickEntry}
                    onBeginEntryDrag={beginEntryDrag}
                    onBeginRowPress={beginRowPress}
                    onRowKey={moveRowByKey}
                    onSetEditingRole={setEditingRoleFor}
                    onRoleChange={changeRole}
                  />
                );
              })}

              {/* Row reorder: where the row will land... */}
              {showInsertLine && (
                <div
                  className="bg-primary pointer-events-none absolute right-0 left-0 z-40 h-[3px] -translate-y-1/2 rounded-full shadow-[0_0_0_2px_var(--background)]"
                  style={{ top: rowDrag.boundaryTop }}
                />
              )}
              {/* ...and the lifted row, following the pointer (moved on the DOM). */}
              <div
                ref={rowGhostRef}
                aria-hidden
                className="pointer-events-none absolute top-0 left-0 z-50 will-change-transform"
                style={{ display: rowDrag ? "block" : "none", width: TECH_COL_WIDTH + 24 }}
              >
                {rowDragTech && (
                  <div
                    className="bg-card ring-primary flex -rotate-1 items-center gap-2 rounded-md px-2 py-2 shadow-xl ring-2"
                    style={{ minHeight: rowDrag?.rowHeight }}
                  >
                    <GripVertical className="text-primary size-4 shrink-0" />
                    <div className="min-w-0">
                      <div className="truncate text-sm font-medium">
                        {rowDragCount > 1 ? `${rowDragCount} technicians` : rowDragTech.display_name}
                      </div>
                      <div className="text-muted-foreground truncate text-[10px]">
                        {rowDragCount > 1 ? `${rowDragTech.display_name} and ${rowDragCount - 1} more` : rowDragTech.role_name}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* What the drop will do, next to the cursor. */}
      {entryDrag &&
        createPortal(
          <div ref={pillRef} className="pointer-events-none fixed top-0 left-0 z-[100] will-change-transform">
            <div
              className={cn(
                "flex max-w-xs flex-col gap-0.5 rounded-lg px-2.5 py-1.5 text-xs shadow-lg ring-1",
                entryDrag.blockedReason
                  ? "bg-destructive ring-destructive text-on-tone"
                  : "bg-popover text-popover-foreground ring-foreground/10",
              )}
            >
              {entryDrag.blockedReason ? (
                <span className="flex items-center gap-1.5 font-medium">
                  <Ban className="size-3.5 shrink-0" />
                  {entryDrag.blockedReason}
                </span>
              ) : entryDrag.mode === "resize" ? (
                <>
                  <span className="flex items-center gap-1.5 font-medium">
                    <MoveHorizontal className="text-primary size-3.5 shrink-0" />
                    Ends {formatTimeAmPm(minutesToHhmm(entryDrag.endMin))}
                  </span>
                  <span className="text-muted-foreground">
                    {formatRange(entryDrag.startMin, entryDrag.endMin)} ·{" "}
                    {formatDuration(entryDrag.endMin - entryDrag.startMin)}
                  </span>
                </>
              ) : (
                <>
                  {entryDrag.copy && (
                    <span className="text-primary flex items-center gap-1.5 font-medium">
                      <Plus className="size-3.5 shrink-0" />
                      {entryDrag.entry.entry_type === "free_text"
                        ? "Copy the note here"
                        : dragTechChanged
                          ? `Add ${nameOf(entryDrag.targetTech)} to this appointment`
                          : "Drop on another technician to add them"}
                    </span>
                  )}
                  {dragTechChanged && !entryDrag.copy && (
                    <span className="flex items-center gap-1.5">
                      <UserRound className="text-primary size-3.5 shrink-0" />
                      <span className="truncate">{nameOf(entryDrag.sourceTech)}</span>
                      <ArrowRight className="size-3 shrink-0" />
                      <b className="truncate">{nameOf(entryDrag.targetTech)}</b>
                    </span>
                  )}
                  {dragTimeChanged && !(entryDrag.copy && entryDrag.entry.entry_type !== "free_text") && (
                    <span className="flex items-center gap-1.5">
                      <Clock className="text-primary size-3.5 shrink-0" />
                      <b>{formatRange(entryDrag.startMin, entryDrag.endMin)}</b>
                    </span>
                  )}
                  {dragTimeChanged && !entryDrag.copy && (
                    <span className="text-muted-foreground pl-5">
                      was {formatRange(entryDrag.origStartMin, entryDrag.origEndMin)}
                    </span>
                  )}
                  {!dragTechChanged && !dragTimeChanged && !entryDrag.copy && (
                    <span className="text-muted-foreground">
                      Drag sideways to change the time, or up / down to reassign · hold Ctrl to copy
                    </span>
                  )}
                </>
              )}
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}

type TechnicianRowProps = {
  technician: TechnicianReference;
  // All of this technician's entries for the day (any shift) — a stable array.
  entries: ScheduleEntry[];
  // The grid this row is in.
  shift: ShiftType;
  date: string;
  windows: ShiftWindows;
  leave: LeaveRecord | undefined;
  tags: TechnicianTag[];
  roleColor: string | null;
  fieldVis: FieldVis;
  hourCells: HourCell[];
  bounds: Bounds;
  laneHeight: number;
  isEditable: boolean;
  canEditRoles: boolean;
  canReorder: boolean;
  isEditingRole: boolean;
  roles: TechnicianRole[];
  // Set only when this row is the source or target of a bar drag.
  drag: EntryDrag | null;
  isRowDragSource: boolean;
  // FR-13: ticked to move with the other selected rows.
  selected: boolean;
  onSelectRow: (e: ReactMouseEvent<HTMLElement>, techId: string) => void;
  flash: boolean;
  onAddEntry: (technicianFsmId: string, slot?: SlotSelection) => void;
  onEntryClick: (entry: ScheduleEntry) => void;
  onBeginEntryDrag: (
    e: ReactPointerEvent<HTMLElement>,
    entry: ScheduleEntry,
    placed: Placement,
    sourceTech: string,
    mode: "move" | "resize",
  ) => void;
  onBeginRowPress: (e: ReactPointerEvent<HTMLElement>, techId: string) => void;
  onRowKey: (e: ReactKeyboardEvent<HTMLElement>, techId: string) => void;
  onSetEditingRole: (techId: string | null) => void;
  onRoleChange: (techId: string, roleId: string | null) => void;
};

// One technician's row. Memoised: during a drag only the rows it touches
// (source and target) re-render, which is what keeps dragging smooth on a
// board with many technicians.
const TechnicianRow = memo(function TechnicianRow({
  technician,
  entries,
  shift,
  date,
  windows,
  leave,
  tags,
  roleColor,
  fieldVis,
  hourCells,
  bounds,
  laneHeight,
  isEditable,
  canEditRoles,
  canReorder,
  isEditingRole,
  roles,
  drag,
  isRowDragSource,
  selected,
  onSelectRow,
  flash,
  onAddEntry,
  onEntryClick,
  onBeginEntryDrag,
  onBeginRowPress,
  onRowKey,
  onSetEditingRole,
  onRoleChange,
}: TechnicianRowProps) {
  const id = technician.fsm_resource_id;
  // Every job of theirs that day, in full (the grid's hours are fitted to them).
  const technicianShift = technician.shift;
  const placements = useMemo(
    () => placeRowEntries(entriesForGrid(entries, technicianShift, shift, date, windows), bounds, date),
    [entries, technicianShift, shift, bounds, date, windows],
  );
  const rowEntries = useMemo(() => placements.map((p) => p.entry), [placements]);
  const dayEnd = dayLimits(windows).end;

  // L-2: flag entries that overlap another appointment for the same
  // technician (allowed, but shown so it's never silent).
  const overlappingIds = useMemo(() => {
    const ids = new Set<string>();
    for (let i = 0; i < rowEntries.length; i += 1) {
      for (let j = i + 1; j < rowEntries.length; j += 1) {
        const a = rowEntries[i];
        const b = rowEntries[j];
        if (
          new Date(a.start_at).getTime() < new Date(b.end_at).getTime() &&
          new Date(a.end_at).getTime() > new Date(b.start_at).getTime()
        ) {
          ids.add(a.id);
          ids.add(b.id);
        }
      }
    }
    return ids;
  }, [rowEntries]);

  // Stack overlapping entries in separate lanes so both are visible; the row
  // grows to fit the busiest moment (YFI v1.5).
  const { laneOf, laneCount } = useMemo(() => laneLayout(rowEntries), [rowEntries]);

  // A bar being moved lands here: preview it in the lane it would take.
  const ghost = drag && drag.mode === "move" && drag.targetTech === id ? drag : null;
  const ghostLane = ghost
    ? laneForRange(
      rowEntries,
      laneOf,
      laneCount,
      { startMin: ghost.startMin, endMin: ghost.endMin, ignoreId: ghost.entry.id },
      date,
    )
    : -1;
  const rowHeight = Math.max(laneCount, ghostLane + 1) * laneHeight + 6;
  const reassignTarget = Boolean(ghost && ghost.targetTech !== ghost.sourceTech);
  const targetBlocked = reassignTarget && Boolean(ghost?.blockedReason);
  const roleLabel = technician.role_name;
  // Role & service only show when switched on in the Fields menu; the row's
  // colour tint still marks the role either way.
  const showRoleLine = fieldVis.roles && !isEditingRole && Boolean(roleLabel || technician.service_type_name);

  const ghostView = ghost
    ? {
        ...spanPct(ghost.startMin, ghost.endMin, bounds),
        top: ghostLane * laneHeight + 2,
        text: ghost.copy
          ? `${ghost.entry.entry_type === "free_text" ? "Copy of " : "Also "}${entryText(ghost.entry, fieldVis, false).primaryText}`
          : entryText(ghost.entry, fieldVis, false).primaryText,
      freeText: ghost.entry.entry_type === "free_text",
    }
    : null;

  return (
    <div
      data-tech-fsm={id}
      className={cn(
        "group/row relative flex items-stretch border-b transition-opacity last:border-0",
        isRowDragSource && "opacity-40",
        selected && "bg-primary/5",
      )}
      style={{ backgroundColor: roleColor ? `${roleColor}0f` : undefined }}
    >
      <div
        className={cn(
          "bg-card sticky left-0 z-30 flex shrink-0 flex-col justify-center gap-1 border-r py-1.5 pr-2",
          canReorder ? "pl-8" : "pl-2",
          reassignTarget && (targetBlocked ? "ring-destructive ring-2 ring-inset" : "ring-primary ring-2 ring-inset"),
        )}
        style={{
          width: TECH_COL_WIDTH,
          borderLeft: roleColor ? `3px solid ${roleColor}` : undefined,
        }}
      >
        {/* Team row order: a full-height handle down the left of the name cell,
            big enough to grab comfortably with a mouse. */}
        {canReorder && (
          <Hint label="Drag to reorder, or click and use ↑ ↓">
            <button
              type="button"
              data-grip={id}
              onPointerDown={(e) => onBeginRowPress(e, id)}
              onKeyDown={(e) => onRowKey(e, id)}
              // A long press on touch would otherwise open the context menu.
              onContextMenu={(e) => e.preventDefault()}
              className="group/grip text-muted-foreground hover:bg-muted hover:text-foreground focus:bg-primary/10 focus:text-primary data-[pressing=true]:bg-primary/15 data-[pressing=true]:text-primary absolute inset-y-0 left-0 flex w-7 cursor-grab touch-none items-center justify-center opacity-0 transition-[opacity,background-color,color] duration-150 group-hover/row:opacity-100 focus:opacity-100 focus:outline-none active:cursor-grabbing data-[pressing=true]:opacity-100"
              aria-label={`Reorder ${technician.display_name}: drag the handle, or use the arrow keys`}
            >
              <GripVertical className="size-4 transition-transform duration-200 group-data-[pressing=true]/grip:scale-125" />
            </button>
          </Hint>
        )}
        <div className="group flex min-w-0 items-start gap-1">
          {canReorder && (
            <Hint label="Tick to move this row with others (Shift-click for a range)">
              <input
                type="checkbox"
                checked={selected}
                onChange={() => undefined}
                onClick={(e) => onSelectRow(e, id)}
                className={cn(
                  "accent-primary mt-0.5 size-3.5 shrink-0 cursor-pointer transition-opacity",
                  selected ? "opacity-100" : "opacity-0 group-hover/row:opacity-100 focus:opacity-100",
                )}
                aria-label={`Select ${technician.display_name} to move with other rows`}
              />
            </Hint>
          )}
          <Hint label={technician.display_name}>
            <span
              className="line-clamp-2 min-w-0 flex-1 text-sm leading-tight font-medium break-words"
              style={{ color: roleColor ?? undefined }}
            >
              {technician.display_name}
            </span>
          </Hint>
          {/* FR-1: edit this technician's role without leaving the board. */}
          {canEditRoles && !isEditingRole && (
            <Hint label={`Edit role for ${technician.display_name}`}>
              <button
                type="button"
                onClick={() => onSetEditingRole(id)}
                className="text-muted-foreground hover:text-foreground shrink-0 rounded p-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus:opacity-100"
                aria-label={`Edit role for ${technician.display_name}`}
              >
                <SquarePen className="size-3" />
              </button>
            </Hint>
          )}
        </div>
        {canEditRoles && isEditingRole && (
          <Select
            defaultOpen
            value={technician.role_id ?? NO_ROLE_VALUE}
            onValueChange={(v) => {
              onRoleChange(id, v === NO_ROLE_VALUE ? null : v);
              onSetEditingRole(null);
            }}
            onOpenChange={(open) => {
              if (!open) onSetEditingRole(null);
            }}
          >
            <SelectTrigger size="sm" className="h-7 w-full text-xs" aria-label={`Role for ${technician.display_name}`}>
              <SelectValue placeholder="Set role" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NO_ROLE_VALUE}>No role</SelectItem>
              {roles.map((r) => (
                <SelectItem key={r.id} value={r.id}>
                  {r.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
        {(showRoleLine || leave) && (
          <div className="flex min-w-0 flex-wrap items-center gap-1">
            {showRoleLine &&
              roleLabel &&
              (roleColor ? (
                <span
                  className="rounded px-1 py-0.5 text-[9px] font-semibold tracking-wide uppercase"
                  style={{ backgroundColor: `${roleColor}22`, color: roleColor }}
                >
                  {roleLabel}
                </span>
              ) : (
                <span className="text-muted-foreground text-[10px]">{roleLabel}</span>
              ))}
            {showRoleLine && technician.service_type_name && (
              <span className="text-muted-foreground truncate text-[10px]">{technician.service_type_name}</span>
            )}
            {leave && (
              <span className="rounded bg-warning/15 px-1 py-0.5 text-[10px] font-medium text-warning">
                Unavailable
              </span>
            )}
          </div>
        )}
        {fieldVis.tags && tags.length > 0 && (
          <div className="flex flex-wrap gap-0.5">
            {tags.map((tag) => (
              <Badge key={tag.id} variant="secondary" className="px-1 py-0 text-[10px]">
                {tag.name}
              </Badge>
            ))}
          </div>
        )}
      </div>

      <div
        data-track
        className={cn("relative min-w-0 flex-1", leave && "bg-warning/10")}
        // min-height (not height) so the track also fills a taller name cell.
        style={{ minHeight: rowHeight, transition: "min-height 120ms ease-out" }}
      >
        {/* One clickable cell per hour: clicking 5–6 AM opens the add dialog
            with 5:00 AM–6:00 AM already selected. */}
        {hourCells.map((cell) => (
          <Hint
            key={cell.start}
            label={
              leave
                ? "On leave — unavailable"
                : isEditable
                  ? `Add ${formatRange(cell.start, cell.end)} for ${technician.display_name}`
                  : undefined
            }
          >
            <button
              type="button"
              disabled={!isEditable || !!leave}
              onClick={() =>
                onAddEntry(id, {
                  startTime: minutesToHhmm(cell.start),
                  endTime: minutesToHhmm(cell.end),
                })
              }
              className={cn(
                "border-border/40 absolute top-0 bottom-0 border-l",
                isEditable && !leave ? "hover:bg-primary/5 cursor-pointer" : "cursor-default",
                cell.extended && "bg-muted/40",
              )}
              style={{ left: `${cell.leftPct}%`, width: `${cell.widthPct}%` }}
            />
          </Hint>
        ))}

        {leave && (
          <span className="pointer-events-none absolute top-1 left-2 z-10 text-[11px] font-medium text-warning">
            On Leave: {leave.leave_type} ({formatZonedDate(leave.start_at)}–
            {formatZonedDate(leave.end_at)})
          </span>
        )}

        {/* This row is where a dragged bar would be reassigned to. */}
        {reassignTarget && (
          <span
            className={cn(
              "pointer-events-none absolute inset-0 z-[5]",
              targetBlocked ? "bg-destructive/10" : "bg-primary/10",
            )}
          />
        )}

        {placements.map(({ entry, placed }) => {
          const { startMin, endMin, allDay, clippedStart, clippedEnd } = placed;
          const carried = Boolean(entry.carried_over);
          const beingDragged = drag !== null && drag.entry.id === entry.id && drag.sourceTech === id;
          const resizing = beingDragged && drag.mode === "resize";
          // A copy leaves the original where it is.
          const movingAway = beingDragged && drag.mode === "move" && !drag.copy;
          const shownEnd = resizing ? drag.endMin : endMin;
          const { leftPct, widthPct } = resizing ? spanPct(placed.visibleStart, shownEnd, bounds) : placed;
          const isFreeText = entry.entry_type === "free_text";

          // The grid is fitted to its rows' jobs, so only midnight cuts a bar.
          const runsOn: string[] = [];
          if (carried) {
            runsOn.push(
              `Started ${formatZonedDate(entry.start_at, { weekday: "short", day: "numeric", month: "short" })} and runs on into this day. Open it to go to that day`,
            );
          } else if (startMin < 0) {
            runsOn.push("Starts the day before");
          }
          if (endMin > dayEnd) runsOn.push("Runs on past midnight into the next day");
          const runsOnNote = runsOn.length > 0 ? ` · ${runsOn.join(" · ")}` : "";
          /* DEV-393: moved here from another day; the day it was first planned for stays known. */
          const firstDay = movedFrom(entry);
          const movedNote = firstDay
            ? ` · Moved from ${formatZonedDate(zonedTimeToUtc(firstDay, "12:00"), { weekday: "short", day: "numeric", month: "short" })}`
            : "";
          const conflictsWithLeave = leave ? entryOverlapsLeave(entry, leave) : false;
          const label = entryLabel(entry);
          const timeLabel = allDay ? "All Day" : formatRange(startMin, shownEnd);

          const syncFailed = entry.sync_status === "failed";
          const overlaps = overlappingIds.has(entry.id);

          // FR-3 (as decided 18 Sep: mirror FSM's own statuses): the bar is coloured
          // by the appointment's status in FSM; the row tint is the role, so the two
          // channels never collide. An appointment not yet created in FSM reads as
          // Scheduled -- that is the plan for it. A failed sync is a portal state,
          // not a job status: red with stripes, so it can't be mistaken for
          // Cannot complete (solid red).
          const state: AppointmentState | null = isFreeText
            ? null
            : entry.fsm_appointment_id
              ? resolveAppointmentState(entry.fsm_status)
              : "scheduled";
          const stateLabel = state ? APPOINTMENT_STATE_LABELS[state] : null;
          /* DEV-489: AMC work, in the brand colour so it reads apart from notes and FSM jobs. */
          const isAmcWork = Boolean(entry.amc_kind);
          const boxColour = syncFailed
            ? "bg-danger text-on-tone"
            : isAmcWork
              ? "border border-brand/50 bg-brand/80 text-white"
              : isFreeText
              ? "border border-dashed border-border bg-ink/40 text-white dark:bg-ink/25"
              : APPOINTMENT_STATE_STYLES[state ?? "scheduled"].bar;

          // Rings only mark real, actionable states: a leave conflict.
          const ring = conflictsWithLeave ? "ring-2 ring-destructive" : "";

          const tooltip = syncFailed
            ? `Sync failed: ${entry.last_sync_error || "Zoho FSM rejected the change"}. Open to retry.`
            : allDay
              ? `${stateLabel ? `${stateLabel} · ` : ""}${label} — All Day`
              : conflictsWithLeave
                ? `Conflict: ${technician.display_name} is on leave during this appointment (${timeLabel})${runsOnNote}`
                : `${stateLabel ? `${stateLabel} · ` : ""}${label} — ${timeLabel}${!isFreeText && entry.fsm_appointment_id && entry.sync_status === "synced"
                  ? " · Synced to Zoho FSM"
                  : entry.entry_type === "new_appointment" && !entry.fsm_appointment_id
                    ? " · Will be created in FSM on approval"
                    : ""
                }${overlaps ? " · Overlaps another appointment for this technician" : ""}${entry.origin === "fsm" ? " · Booked in Zoho FSM" : ""}${isAmcWork ? ` · AMC ${entry.amc_visit_type ?? "work"}, ${entry.amc_ref ?? ""}: changed in AMC, not sent to FSM` : ""}${movedNote}${runsOnNote}`;

          // N1: sync-status icon.
          const synced = !isFreeText && Boolean(entry.fsm_appointment_id) && entry.sync_status === "synced";
          const pendingCreate = entry.entry_type === "new_appointment" && !entry.fsm_appointment_id && !syncFailed;

          // Vertical lane so overlapping entries stack (YFI v1.5). A small 2px
          // inset keeps stacked bars apart.
          const lane = laneOf.get(entry.id) ?? 0;
          const laneTop = lane * laneHeight + 2;
          const laneBoxHeight = laneHeight - 4;
          // Moved only where it is drawn whole; stretched wherever its end is.
          const resizable = isEditable && !allDay && !carried && !clippedEnd && !isAmcWork;
          const draggable = resizable && !clippedStart;
          const { primaryText, secondaryText } = entryText(entry, fieldVis, allDay);

          return (
            <Hint key={entry.id} label={beingDragged ? undefined : tooltip}>
              <button
                type="button"
                data-entry-id={entry.id}
                onPointerDown={(e) => onBeginEntryDrag(e, entry, placed, id, "move")}
                // Pointer clicks are handled on pointer-up (so a drag isn't also
                // a click); this only catches keyboard activation.
                onClick={(e) => {
                  if (e.detail === 0) onEntryClick(entry);
                }}
                className={cn(
                  "group/bar absolute flex flex-col justify-center gap-0.5 overflow-hidden rounded border-r border-black/15 px-2 text-left shadow-sm transition-[box-shadow,filter,opacity] select-none",
                  boxColour,
                  movingAway
                    ? "z-10 opacity-35 shadow-none outline-2 -outline-offset-2 outline-white/80 outline-dashed"
                    : resizing
                      ? "ring-primary z-20 shadow-md ring-2 ring-offset-1"
                      : cn("z-10", ring),
                  draggable ? "cursor-grab hover:shadow-md hover:brightness-110 active:cursor-grabbing" : "cursor-pointer",
                  // A square, open edge where the job runs on beyond this grid.
                  clippedStart && "rounded-l-none border-l-2 border-dashed border-l-white/80",
                  clippedEnd && "rounded-r-none border-r-2 border-dashed border-r-white/80 pr-5",
                )}
                style={{
                  left: `${leftPct}%`,
                  width: `${widthPct}%`,
                  top: laneTop,
                  height: laneBoxHeight,
                  touchAction: "none",
                  transition: resizing ? "width 90ms ease-out" : undefined,
                  backgroundImage: syncFailed ? SYNC_FAILED_STRIPES : undefined,
                }}
              >
                <span className="flex items-center gap-1 truncate text-[11px] leading-tight font-medium">
                  {clippedStart && (
                    <ChevronsLeft
                      className="-ml-1 size-3.5 shrink-0"
                      aria-label={`Started earlier, at ${clockLabel(startMin)}`}
                    />
                  )}
                  {syncFailed && <AlertTriangle className="size-3.5 shrink-0" />}
                  {synced && <CircleCheck className="size-3.5 shrink-0" aria-label="Synced to FSM" />}
                  {pendingCreate && <Clock className="size-3.5 shrink-0" aria-label="Pending creation in FSM" />}
                  {overlaps && <Layers className="size-3.5 shrink-0" aria-label="Overlaps another appointment" />}
                  <span className="truncate">{primaryText}</span>
                </span>
                {secondaryText && (
                  <span className="truncate text-[10px] leading-tight opacity-85">{secondaryText}</span>
                )}
                {clippedEnd && (
                  <span
                    className="absolute inset-y-0 right-0 flex w-5 items-center justify-center"
                    aria-label={`Runs on until ${clockLabel(endMin)}`}
                  >
                    <ChevronsRight className="size-3.5" />
                  </span>
                )}
                {/* Right edge: drag to change how long the appointment runs. */}
                {resizable && !movingAway && (
                  <Hint label="Drag to change the end time" side="right">
                    <span
                      onPointerDown={(e) => onBeginEntryDrag(e, entry, placed, id, "resize")}
                      className={cn(
                        "absolute inset-y-0 right-0 flex w-2.5 cursor-ew-resize items-center justify-center transition-opacity hover:bg-white/25",
                        resizing ? "bg-white/25 opacity-100" : "opacity-0 group-hover/bar:opacity-100",
                      )}
                      aria-hidden
                    >
                      <span className="h-4 w-[3px] rounded-full border-x border-white/90" />
                    </span>
                  </Hint>
                )}
              </button>
            </Hint>
          );
        })}

        {/* The bar being moved, previewed where it would land. */}
        {ghostView && ghost && (
          <div
            aria-hidden
            className={cn(
              "pointer-events-none absolute z-30 flex flex-col justify-center gap-0.5 overflow-hidden rounded px-2 shadow-lg ring-2 ring-white",
              ghost.blockedReason
                ? "bg-destructive text-on-tone"
                : ghostView.freeText
                  ? "bg-ink/70 text-white dark:bg-ink/25"
                  : "bg-primary text-primary-foreground",
            )}
            style={{
              left: `${ghostView.leftPct}%`,
              width: `${ghostView.widthPct}%`,
              top: ghostView.top,
              height: laneHeight - 4,
              transition: "left 90ms ease-out, top 90ms ease-out",
            }}
          >
            <span className="flex items-center gap-1 truncate text-[11px] leading-tight font-semibold">
              {ghost.blockedReason ? <Ban className="size-3.5 shrink-0" /> : <Clock className="size-3.5 shrink-0" />}
              <span className="truncate">{formatRange(ghost.startMin, ghost.endMin)}</span>
            </span>
            <span className="truncate text-[10px] leading-tight opacity-90">{ghostView.text}</span>
          </div>
        )}

        {/* Just dropped here: a brief highlight. */}
        <span
          className={cn(
            "bg-primary/15 pointer-events-none absolute inset-0 z-[6] transition-opacity duration-700",
            flash ? "opacity-100" : "opacity-0",
          )}
        />
      </div>
    </div>
  );
});
