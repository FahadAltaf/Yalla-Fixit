import { z } from "zod";

import { ACCESS_TYPE_LABELS, TRADES, WEEKDAY_SHORT } from "./client-profile";

/**
 * AMC visits on the board (BRD v0.3 5.11; Phase 9: DEV-356, 392-399).
 * Pure rules: which trade a service needs, the crew and time a visit
 * suggests, which technicians are competent and free, what blocks an
 * assignment, and where confirmation and access stand. No imports beyond
 * the AMC rules, so routes, screens and tests share them.
 */

export type Trade = (typeof TRADES)[number];

/* ------------------------------------------------------------------ */
/* Trades                                                              */
/* ------------------------------------------------------------------ */

/* The AMC services in AMC Settings, by the trade that carries them out. */
const TRADE_BY_SERVICE: Record<string, Trade> = {
  "ac-ppm": "ac",
  "duct-cleaning": "ac",
  "coil-cleaning": "ac",
  "electrical-ppm": "electrical",
  "plumbing-ppm": "plumbing",
  "water-pump": "plumbing",
  "roof-drain": "plumbing",
  "water-tank": "plumbing",
  handyman: "handyman",
};

/**
 * The trade a service needs: the property's scope says so when it has a
 * line for it; else the catalogue; else the service's name; else "other".
 */
export function tradeForService(serviceId: string, label: string, scopeTrade?: string | null): Trade {
  if (scopeTrade && (TRADES as readonly string[]).includes(scopeTrade)) return scopeTrade as Trade;
  if (TRADE_BY_SERVICE[serviceId]) return TRADE_BY_SERVICE[serviceId];
  const name = `${serviceId} ${label}`.toLowerCase();
  if (/\b(ac|a\/c|hvac|chiller|duct|coil|air)/.test(name)) return "ac";
  if (/plumb|pump|drain|water|tank/.test(name)) return "plumbing";
  if (/electr|lighting|db board|power/.test(name)) return "electrical";
  if (/civil|paint|tile|mason/.test(name)) return "civil";
  if (/handyman|carpent/.test(name)) return "handyman";
  return "other";
}

/* ------------------------------------------------------------------ */
/* The crew and time a visit suggests (DEV-396)                        */
/* ------------------------------------------------------------------ */

export interface CrewNeed {
  trades: Trade[];
  durationMinutes: number;
  headcount: number;
}

/**
 * Trade and headcount from the visit's lines, time from the standard
 * durations (AMC configuration; to confirm): one service takes the base
 * time and each extra unit adds to it; a clubbed visit adds its lines up.
 * One technician per trade, which a multi-skilled technician can cover.
 */
export function crewNeed(
  lines: Array<{ trade: Trade; units?: number | null }>,
  durations: { durationPerServiceMinutes: number; durationPerExtraUnitMinutes: number },
): CrewNeed {
  const trades = [...new Set(lines.map((l) => l.trade))];
  const durationMinutes = lines.reduce(
    (sum, l) => sum + durations.durationPerServiceMinutes + Math.max(0, (l.units ?? 1) - 1) * durations.durationPerExtraUnitMinutes,
    0,
  );
  return { trades, durationMinutes: Math.max(durations.durationPerServiceMinutes, durationMinutes), headcount: Math.max(1, trades.length) };
}

/* ------------------------------------------------------------------ */
/* Who is competent and free                                           */
/* ------------------------------------------------------------------ */

export const SKILL_LEVELS = ["trainee", "competent", "expert"] as const;
export type SkillLevel = (typeof SKILL_LEVELS)[number];
export const SKILL_LEVEL_LABELS: Record<SkillLevel, string> = { trainee: "Trainee", competent: "Competent", expert: "Expert" };

export interface TechnicianFacts {
  fsmId: string;
  name: string;
  active: boolean;
  shift: string | null;
  skills: Array<{ trade: Trade; level: SkillLevel; certificateExpires: string | null }>;
  areas: string[];
  hasVehicle: boolean;
  isDriver: boolean;
  accessPermissions: string[];
  /** The portal login the mobile app signs in with (technician_reference.user_profile_id), when there is one. */
  accountId?: string | null;
  /** From Zoho FSM; a new login uses it. */
  email?: string | null;
}

export interface VisitNeed {
  trades: Trade[];
  date: string;
  /** Community or area of the property, when known. */
  area?: string | null;
  /**
   * The property's security clearances, shown on the visit for information.
   * They no longer decide who can be assigned (23 Nov 2026, the user): access
   * is arranged per visit (Access tab, checked at Start visit).
   */
  accessTypes: string[];
  /**
   * Kept for callers written before DEV-490; it no longer changes anything:
   * no AMC work restricts by skill now (BRD v0.4 5.11).
   */
  skillAsNote?: boolean;
}

export interface TechnicianBusy {
  onLeave: boolean;
  /** Bookings (AMC visits or scheduled jobs) that overlap the slot. */
  overlaps: number;
  /** Minutes already booked that day. */
  workloadMinutes: number;
}

export interface TechnicianFit {
  fsmId: string;
  name: string;
  /** Trades of the visit this technician is confirmed competent for (valid certificate). */
  covers: Trade[];
  /** Why they cannot be assigned (BRD: blocked like leave). */
  blockers: string[];
  /** Worth knowing, but not blocking. */
  notes: string[];
  workloadMinutes: number;
  /** Higher is a better pick. */
  score: number;
  /** Already booked at that time (DEV-490): shown and marked, and can still be picked. */
  booked?: boolean;
  /** The portal login, when there is one (undefined when not known). */
  accountId?: string | null;
  email?: string | null;
}

const competent = (s: { level: SkillLevel; certificateExpires: string | null }, date: string) =>
  s.level !== "trainee" && (!s.certificateExpires || s.certificateExpires >= date);

/**
 * One technician against one visit (BRD v0.4 5.11, DEV-490, 20 Nov 2026):
 * every technician is listed. No restriction by skill for AMC work -- a
 * confirmed skill for the trade ranks a technician first and makes the
 * suggestion, its absence is only noted. On leave: shown, marked, cannot be
 * picked. Already booked: shown, marked, can still be picked. Not active in
 * FSM: cannot be picked. The property's access rules no longer decide who
 * can be picked (23 Nov 2026, the user): access is arranged per visit.
 */
export function fitFor(t: TechnicianFacts, need: VisitNeed, busy: TechnicianBusy): TechnicianFit {
  const blockers: string[] = [];
  const notes: string[] = [];
  const covers = need.trades.filter((trade) => t.skills.some((s) => s.trade === trade && competent(s, need.date)));
  if (!t.active) blockers.push("Not active in FSM");
  /* No trade named (a call out of an unknown kind): any free technician fits. */
  if (need.trades.length > 0 && covers.length === 0) {
    const expired = need.trades.some((trade) => t.skills.some((s) => s.trade === trade && s.level !== "trainee" && s.certificateExpires && s.certificateExpires < need.date));
    notes.push(expired ? "Certificate expired for this trade" : "No AMC skill for this trade on their profile");
  }
  if (busy.onLeave) blockers.push("On leave that day");
  const booked = busy.overlaps > 0;
  if (booked) notes.push("Already booked at that time");
  if (need.area && t.areas.length && !t.areas.some((a) => need.area!.toLowerCase().includes(a.toLowerCase()) || a.toLowerCase().includes(need.area!.toLowerCase()))) {
    notes.push("Usually works another area");
  }
  if (!t.hasVehicle) notes.push("No vehicle");
  const expert = covers.some((trade) => t.skills.some((s) => s.trade === trade && s.level === "expert"));
  /* A booked technician can be picked, but the free ones rank first. */
  const score = covers.length * 100 + (expert ? 10 : 0) - Math.round(busy.workloadMinutes / 30) - notes.length * 5 - (booked ? 60 : 0);
  return { fsmId: t.fsmId, name: t.name, covers, blockers, notes, workloadMinutes: busy.workloadMinutes, score, booked, accountId: t.accountId ?? null, email: t.email ?? null };
}

/**
 * The suggested crew: the best free, competent technicians covering every
 * trade, preferring one who covers several. Null when some trade has
 * nobody (the coordinator sees which).
 */
export function suggestCrew(fits: TechnicianFit[], trades: Trade[]): { technicianIds: string[]; uncovered: Trade[] } {
  /* The suggestion is free and skilled: a booked technician can be picked by hand, never suggested (DEV-490). */
  /*
    29 Nov 2026 (Sami): a technician with no mobile login was pre-selected, so
    saving stopped on "create the login first". One with a login comes first;
    one without is suggested only when nobody else covers the trade.
  */
  const login = (f: TechnicianFit) => (f.accountId === null ? 0 : 1);
  const eligible = fits.filter((f) => f.blockers.length === 0 && !f.booked).sort((a, b) => login(b) - login(a) || b.score - a.score);
  const chosen: TechnicianFit[] = [];
  const left = new Set(trades);
  while (left.size) {
    const best = eligible
      .filter((f) => !chosen.includes(f))
      .map((f) => ({ f, gain: f.covers.filter((t) => left.has(t)).length }))
      .filter((x) => x.gain > 0)
      .sort((a, b) => b.gain - a.gain || login(b.f) - login(a.f) || b.f.score - a.f.score)[0];
    if (!best) break;
    chosen.push(best.f);
    best.f.covers.forEach((t) => left.delete(t));
  }
  return { technicianIds: chosen.map((f) => f.fsmId), uncovered: [...left] };
}

/**
 * What blocks assigning this crew (BRD 5.11 / DEV-397): any technician
 * with a blocker, or a trade nobody in the crew covers. Empty = allowed.
 */
export function assignmentProblems(fits: TechnicianFit[]): string[] {
  /* DEV-490: only what cannot be picked refuses a crew (leave, inactive, a planned visit's access); skills and bookings do not. */
  return fits.flatMap((f) => f.blockers.map((b) => `${f.name}: ${b.toLowerCase()}`));
}

/** Two time ranges (ISO) overlap. */
export function slotsOverlap(a: { start: string; end: string }, b: { start: string; end: string }): boolean {
  return a.start < b.end && b.start < a.end;
}

/* ------------------------------------------------------------------ */
/* Confirmation (DEV-398)                                              */
/* ------------------------------------------------------------------ */

export const CONFIRMATION_LABELS = {
  pending: "Awaiting the client",
  confirmed: "Confirmed by the client",
  declined: "Client declined",
  no_answer: "No answer after the attempts",
} as const;

export const ATTEMPT_OUTCOMES = ["message_sent", "no_answer", "confirmed", "reschedule_requested", "declined"] as const;
export type AttemptOutcome = (typeof ATTEMPT_OUTCOMES)[number];

/**
 * The client's confirmation as the visit shows it. Still pending, but the
 * client's last answer was a request for another date: it is the team's
 * turn, not the client's (27 Nov 2026: the link's "Ask for another date"
 * left the visit reading "Awaiting the client").
 */
export function confirmationLabel(state: string | null | undefined, attempts: ReadonlyArray<{ outcome: AttemptOutcome; attemptedAt: string }>): string {
  if (!state) return "Not requested yet";
  if (state === "pending") {
    const lastAnswer = attempts
      .filter((a) => a.outcome === "confirmed" || a.outcome === "declined" || a.outcome === "reschedule_requested")
      .sort((a, b) => a.attemptedAt.localeCompare(b.attemptedAt))
      .at(-1);
    if (lastAnswer?.outcome === "reschedule_requested") return "Client asked for another date";
  }
  return CONFIRMATION_LABELS[state as keyof typeof CONFIRMATION_LABELS] ?? state;
}
/**
 * The same answer in a word or two, for a stat tile that has room for one
 * line (3 Dec 2026, the user). The tile's footer says the rest.
 */
export function confirmationShortLabel(state: string | null | undefined, attempts: ReadonlyArray<{ outcome: AttemptOutcome; attemptedAt: string }>): string {
  const full = confirmationLabel(state, attempts);
  const short: Record<string, string> = {
    "Not requested yet": "Not asked",
    "Client asked for another date": "New date asked",
    [CONFIRMATION_LABELS.pending]: "Awaiting",
    [CONFIRMATION_LABELS.confirmed]: "Confirmed",
    [CONFIRMATION_LABELS.declined]: "Declined",
    [CONFIRMATION_LABELS.no_answer]: "No answer",
  };
  return short[full] ?? full;
}

/** "Tue, 8 Dec 2026": how the client's day is written in an attempt's note. */
export function requestedDayText(iso: string): string {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/**
 * The day the client asked for (30 Nov 2026): the attempt's own date, or,
 * for one logged before it had one, the "preferably Tue, 8 Dec 2026" its
 * note carries.
 */
export function requestedDateOf(a: { requestedDate?: string | null; note?: string | null }): string | null {
  if (a.requestedDate && /^\d{4}-\d{2}-\d{2}$/.test(a.requestedDate)) return a.requestedDate;
  const m = /preferably (?:[A-Za-z]{3}, )?(\d{1,2}) ([A-Za-z]{3})[a-z]* (\d{4})/.exec(a.note ?? "");
  if (!m) return null;
  const month = MONTHS.indexOf(m[2].toLowerCase()) + 1;
  if (!month) return null;
  return `${m[3]}-${String(month).padStart(2, "0")}-${m[1].padStart(2, "0")}`;
}

/**
 * The client's open request for another date: their last answer asked for
 * one and the visit has not been moved to it yet. Null when they confirmed
 * or declined since, or the visit already sits on the day they asked for.
 */
export function openDateRequest(
  attempts: ReadonlyArray<{ outcome: AttemptOutcome; attemptedAt: string; note?: string | null; requestedDate?: string | null }>,
  scheduledDay: string | null,
): { date: string | null; note: string | null; at: string } | null {
  const last = [...attempts]
    .filter((a) => a.outcome === "confirmed" || a.outcome === "declined" || a.outcome === "reschedule_requested")
    .sort((a, b) => a.attemptedAt.localeCompare(b.attemptedAt))
    .at(-1);
  if (last?.outcome !== "reschedule_requested") return null;
  const date = requestedDateOf(last);
  if (date && scheduledDay === date) return null;
  return { date, note: last.note ?? null, at: last.attemptedAt };
}

export const ATTEMPT_OUTCOME_LABELS: Record<AttemptOutcome, string> = {
  message_sent: "Request sent",
  no_answer: "No answer",
  confirmed: "Confirmed",
  reschedule_requested: "Asked for another date",
  declined: "Declined",
};

/** The confirmation to-do falls due this many days before the window opens (BRD: 7). */
export function confirmationDue(windowStart: string, today: string, leadDays: number): boolean {
  const due = new Date(`${windowStart}T00:00:00Z`);
  due.setUTCDate(due.getUTCDate() - Math.max(0, leadDays));
  return today >= due.toISOString().slice(0, 10);
}

/** Where a planned visit stands with the client (DEV-492): confirmed, contacted (an attempt or request logged) or not yet. */
export type PpmContactState = "confirmed" | "contacted" | "not_contacted";
export const PPM_CONTACT_LABELS: Record<PpmContactState, string> = { confirmed: "Confirmed", contacted: "Contacted", not_contacted: "Not contacted yet" };
export function ppmContactState(clientConfirmation: string | null | undefined, attempts: number): PpmContactState {
  if (clientConfirmation === "confirmed") return "confirmed";
  return attempts > 0 || clientConfirmation === "no_answer" || clientConfirmation === "declined" ? "contacted" : "not_contacted";
}

export type ConfirmationUrgencyLevel = "calm" | "soon" | "urgent";
export interface ConfirmationUrgency {
  level: ConfirmationUrgencyLevel;
  /** Days from today to the visit day (negative once it has passed). */
  daysLeft: number;
  label: string;
}

/**
 * How pressing an unconfirmed PPM visit is (DEV-491, 20 Nov 2026): by the
 * days left to its day (the slot when placed, else the tentative date).
 * Four days or more: calm; two or three: soon; tomorrow, today or past:
 * urgent. Nothing once the client has confirmed.
 */
export function confirmationUrgency(visitDay: string, today: string, clientConfirmation: string | null | undefined): ConfirmationUrgency | null {
  if (clientConfirmation === "confirmed") return null;
  const daysLeft = Math.round((Date.parse(`${visitDay}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
  if (!Number.isFinite(daysLeft)) return null;
  const level: ConfirmationUrgencyLevel = daysLeft <= 1 ? "urgent" : daysLeft <= 3 ? "soon" : "calm";
  const label =
    daysLeft < 0 ? `Visit day passed ${-daysLeft} day${daysLeft === -1 ? "" : "s"} ago` : daysLeft === 0 ? "Visit today" : daysLeft === 1 ? "Visit tomorrow" : `Visit in ${daysLeft} days`;
  return { level, daysLeft, label };
}

/**
 * The contract's attempt rule (BRD: three attempts two days apart by
 * default), applied to the requests sent with Ask to confirm only (23 Nov
 * 2026, the user): how many were sent, whether they are used up with no
 * answer, and when the next may go. A call or message logged by hand
 * ("Log an attempt") is a record of what happened, not counted or spaced;
 * its answer (confirmed, declined, reschedule) still settles it. Once the
 * client has answered there is no wait for the next request.
 */
export function attemptState(
  attempts: Array<{ outcome: AttemptOutcome; attemptedAt: string }>,
  rule: { attemptCount: number; attemptIntervalDays: number },
  now: Date,
): { tried: number; exhausted: boolean; nextAllowedAt: string | null } {
  const requests = attempts.filter((a) => a.outcome === "message_sent");
  const answered = attempts.some((a) => a.outcome === "confirmed" || a.outcome === "declined" || a.outcome === "reschedule_requested");
  const tried = requests.length;
  const last = requests.map((a) => a.attemptedAt).sort().at(-1) ?? null;
  const nextAllowedAt = !answered && last ? new Date(Date.parse(last) + rule.attemptIntervalDays * 86_400_000).toISOString() : null;
  return { tried, exhausted: !answered && tried >= rule.attemptCount, nextAllowedAt: nextAllowedAt && nextAllowedAt > now.toISOString() ? nextAllowedAt : null };
}

/** What "Log an attempt" records: a call or message and how it went. "Request sent" is Ask to confirm's own. */
export const LOGGED_OUTCOMES = ATTEMPT_OUTCOMES.filter((o) => o !== "message_sent");

/* ------------------------------------------------------------------ */
/* Access (DEV-399)                                                    */
/* ------------------------------------------------------------------ */

export const ACCESS_STATUSES = ["not_required", "pending", "approved", "rejected", "expired"] as const;
export type AccessStatus = (typeof ACCESS_STATUSES)[number];
export const ACCESS_STATUS_LABELS: Record<AccessStatus, string> = {
  not_required: "Not required",
  pending: "Pending",
  approved: "Approved",
  rejected: "Rejected",
  expired: "Expired",
};

/** A property with access rules needs a pass; one without needs nothing. */
export function defaultAccessStatus(accessRuleCount: number): AccessStatus {
  return accessRuleCount > 0 ? "pending" : "not_required";
}

/** An approved pass that runs out before the visit has expired for it. */
export function effectiveAccess(status: AccessStatus | null, validUntil: string | null, visitDate: string): AccessStatus | null {
  if (status === "approved" && validUntil && validUntil < visitDate) return "expired";
  return status;
}

/** The visit is near and still has no usable access (BRD: an alert). */
export function accessAlertDue(status: AccessStatus | null, visitDate: string, today: string, alertDays: number): boolean {
  if (status !== "pending" && status !== "rejected" && status !== "expired") return false;
  const from = new Date(`${visitDate}T00:00:00Z`);
  from.setUTCDate(from.getUTCDate() - Math.max(0, alertDays));
  return today >= from.toISOString().slice(0, 10);
}

/* ------------------------------------------------------------------ */
/* What the routes accept                                              */
/* ------------------------------------------------------------------ */

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date");
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use a time (HH:MM)");
const uuid = z.string().uuid();
const optionalText = (max: number) => z.string().trim().max(max).optional().nullable().transform((v) => (v && v.length ? v : null));
const fsmIds = z.array(z.string().trim().min(1).max(40)).max(20);

export const technicianProfileSchema = z
  .object({
    areas: z.array(z.string().trim().min(1).max(80)).max(30),
    hasVehicle: z.boolean(),
    isDriver: z.boolean(),
    tools: z.array(z.string().trim().min(1).max(80)).max(50),
    accessPermissions: z.array(z.string().trim().min(1).max(80)).max(50),
    notes: optionalText(1000),
    skills: z
      .array(
        z
          .object({
            trade: z.enum(TRADES),
            level: z.enum(SKILL_LEVELS),
            certificate: optionalText(200),
            certificateExpires: isoDate.optional().nullable(),
          })
          .strict(),
      )
      .max(TRADES.length)
      .refine((rows) => new Set(rows.map((r) => r.trade)).size === rows.length, { message: "One row per trade" }),
  })
  .strict();
export type TechnicianProfileInput = z.infer<typeof technicianProfileSchema>;

export const boardActionSchema = z.discriminatedUnion("action", [
  /* Put a visit on the board: day, start, crew (blocked without skill, access, or when on leave / booked). */
  z
    .object({
      action: z.literal("place"),
      visitId: uuid,
      date: isoDate,
      startTime: hhmm,
      durationMinutes: z.number().int().min(15).max(1440).optional().nullable(),
      technicianIds: fsmIds.min(1, "Choose at least one technician"),
      leadTechnicianId: z.string().trim().max(40).optional().nullable(),
      overrideReason: optionalText(500),
      reason: optionalText(500),
      /* DEV-493: booked inside the property's access lead time on purpose. */
      insideLeadTime: z.boolean().optional(),
      /* DEV-496: an AMC approver's reason for booking on an expired contract. */
      expiredReason: optionalText(500),
    })
    .strict(),
  /* Move one or several to another day / time; crews stay. Outside the window is a reschedule (reason). */
  z
    .object({ action: z.literal("move"), visitIds: z.array(uuid).min(1).max(50), date: isoDate, startTime: hhmm.optional().nullable(), reason: optionalText(500), insideLeadTime: z.boolean().optional(), expiredReason: optionalText(500) })
    .strict(),
  /* Change the crew of one or several. */
  z
    .object({ action: z.literal("reassign"), visitIds: z.array(uuid).min(1).max(50), technicianIds: fsmIds.min(1), overrideReason: optionalText(500) })
    .strict(),
  z.object({ action: z.literal("unplace"), visitId: uuid }).strict(),
]);
export type BoardAction = z.infer<typeof boardActionSchema>;

export const visitActionSchema = z.discriminatedUnion("action", [
  /* The confirmation request to the client: WhatsApp prepared (link), or email sent. */
  z.object({ action: z.literal("request_confirmation"), channel: z.enum(["whatsapp", "email"]) }).strict(),
  z
    .object({
      action: z.literal("attempt"),
      channel: z.enum(["whatsapp", "call", "sms", "email"]),
      outcome: z.enum(ATTEMPT_OUTCOMES),
      note: optionalText(500),
      /* Asked for another date: the day they asked for (30 Nov 2026). */
      requestedDate: isoDate.optional().nullable(),
    })
    .strict(),
  z
    .object({
      action: z.literal("access"),
      status: z.enum(ACCESS_STATUSES),
      validUntil: isoDate.optional().nullable(),
      documentId: uuid.optional().nullable(),
      note: optionalText(500),
    })
    .strict(),
  /* Passes (17 Nov 2026): each with its own valid-until and note; the visit's access follows them. */
  z
    .object({
      action: z.literal("pass"),
      documentId: uuid,
      validUntil: isoDate.nullable(),
      note: optionalText(500),
      /* Which of the property's access rules it is for (null: none), and where it stands (17 Nov 2026). */
      accessRuleId: uuid.nullable().optional(),
      accessStatus: z.enum(ACCESS_STATUSES).optional(),
    })
    .strict(),
  z.object({ action: z.literal("pass_remove"), documentId: uuid }).strict(),
  z.object({ action: z.literal("passes_changed") }).strict(),
  /* The office starts the visit (17 Nov 2026); only then does the phone open its job sheet. */
  z.object({ action: z.literal("start") }).strict(),
]);

/**
 * A visit moved to another day: the client's yes was for the old day, so
 * they are asked again (3 Dec 2026). A visit that was "confirmed" only
 * because the client said yes goes back to scheduled; a reschedule keeps
 * its own status.
 */
export function confirmationAfterNewDay(v: { client_confirmation?: unknown; status?: unknown }, newStatus?: string | null): Record<string, unknown> {
  if (v.client_confirmation !== "confirmed") return {};
  return {
    client_confirmation: "pending",
    confirmed_at: null,
    confirmed_by: null,
    confirmation_channel: null,
    ...(!newStatus && v.status === "confirmed" ? { status: "scheduled" } : {}),
  };
}

/** A property access rule, as far as its permitted days and hours go (0 = Sunday; none = any day). */
export interface AccessWindowRule {
  accessType: string;
  permittedDays: readonly (string | number)[];
  permittedFrom: string | null;
  permittedTo: string | null;
}

const DUBAI_OFFSET_MS = 4 * 60 * 60_000;
const dubaiParts = (iso: string) => {
  const d = new Date(Date.parse(iso) + DUBAI_OFFSET_MS);
  return { day: d.getUTCDay(), time: d.toISOString().slice(11, 16), date: d.toISOString().slice(0, 10) };
};

/**
 * Whether the visit's time is one the property lets the crew in (3 Dec
 * 2026): a gate pass for Sunday to Thursday, 08:00-17:00 does not get the
 * crew in on a Friday, however approved the pass. Null when every rule
 * allows the visit's day and hours (or no time is set yet); else what is
 * wrong, for the Access tab, the start check and the booking warning.
 *
 * opts.day: a booking with a day but no time yet is checked on the day
 * alone. opts.what names the job ("call out"); opts.ending replaces the
 * closing advice.
 */
export function accessWindowProblem(
  rules: readonly AccessWindowRule[],
  scheduledStart: string | null,
  scheduledEnd: string | null,
  opts: { day?: string | null; what?: string; ending?: string } = {},
): string | null {
  const timed = Boolean(scheduledStart && Number.isFinite(Date.parse(scheduledStart)));
  const dayOnly = !timed && opts.day && /^\d{4}-\d{2}-\d{2}$/.test(opts.day) ? opts.day : null;
  if (!timed && !dayOnly) return null;
  const start = timed ? dubaiParts(scheduledStart!) : { day: new Date(`${dayOnly}T00:00:00Z`).getUTCDay(), time: null as string | null, date: dayOnly! };
  const end = timed && scheduledEnd && Number.isFinite(Date.parse(scheduledEnd)) ? dubaiParts(scheduledEnd) : null;
  for (const r of rules) {
    const days = r.permittedDays.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6);
    const from = r.permittedFrom?.slice(0, 5) || null;
    const to = r.permittedTo?.slice(0, 5) || null;
    const dayOk = days.length === 0 || days.length === 7 || days.includes(start.day);
    const fromOk = !from || !start.time || start.time >= from;
    /* A visit running past midnight ends on another day: its end is checked against the hours only on the same day. */
    const toOk = !to || !start.time || (end ? end.date === start.date && end.time <= to : start.time < to);
    if (dayOk && fromOk && toOk) continue;
    const label = ACCESS_TYPE_LABELS[r.accessType as keyof typeof ACCESS_TYPE_LABELS] ?? r.accessType.replace(/_/g, " ");
    const allowedDays = days.length === 0 || days.length === 7 ? "any day" : [...days].sort().map((d) => WEEKDAY_SHORT[d]).join(", ");
    const hours = from && to ? `, ${from}–${to}` : from ? `, from ${from}` : to ? `, until ${to}` : "";
    const [, m, d] = start.date.split("-");
    const when = `${WEEKDAY_SHORT[start.day]} ${d}/${m}${start.time ? `, ${start.time}${end ? `–${end.time}` : ""}` : ""}`;
    return `${label} lets the crew in ${allowedDays}${hours}; the ${opts.what ?? "visit"} is ${when}. ${opts.ending ?? "Move the visit to a time it allows."}`;
  }
  return null;
}

/** What must be in place before a visit starts, and the tab where each is filled in. */
export type StartProblem = { tab: "crew" | "client" | "access" | null; text: string };

/**
 * Start visit (17 Nov 2026): the crew is chosen, its time is set, the client
 * has confirmed and the access is sorted. Until then the visit cannot start
 * and the inspector cannot fill the job sheet.
 */
export function startProblems(v: {
  status: string;
  contractActive: boolean;
  /** The contract's first day of coverage and today, both YYYY-MM-DD in Dubai. */
  coverageStart?: string | null;
  today?: string;
  technicianIds: readonly string[];
  scheduledStart: string | null;
  scheduledEnd: string | null;
  clientConfirmation: string | null;
  accessStatus: string | null;
  /** The property's access rules: the visit must fall on a day and at hours they allow. */
  accessRules?: readonly AccessWindowRule[];
}): StartProblem[] {
  const startable = ["not_scheduled", "scheduled", "rescheduled", "confirmed", "pending_access"];
  if (!startable.includes(v.status)) return [{ tab: null, text: `The visit is ${v.status.replace(/_/g, " ")}, so it cannot be started.` }];
  const out: StartProblem[] = [];
  if (!v.contractActive) out.push({ tab: null, text: "The contract is not active." });
  /*
    Not before the contract's coverage starts (3 Dec 2026): a visit closed
    before then could not be counted against the contract ("That date is
    outside the contract period"), so it was done and never used up.
  */
  if (v.coverageStart && v.today && v.today < v.coverageStart) {
    const [y, m, d] = v.coverageStart.split("-");
    out.push({ tab: null, text: `Coverage starts on ${d}/${m}/${y}: the visit can start from then.` });
  }
  if (!v.technicianIds.length) out.push({ tab: "crew", text: "Choose the crew." });
  if (!v.scheduledStart || !v.scheduledEnd) out.push({ tab: "crew", text: "Set the visit's date and time." });
  if (v.clientConfirmation !== "confirmed") out.push({ tab: "client", text: "Confirm the visit with the client." });
  /* From the passes' status (17 Nov 2026): only an approved pass valid on the day lets the crew in. */
  if (v.accessStatus !== "approved" && v.accessStatus !== "not_required") {
    out.push({ tab: "access", text: accessProblemText(v.accessStatus) });
  }
  const outside = accessWindowProblem(v.accessRules ?? [], v.scheduledStart, v.scheduledEnd);
  if (outside) out.push({ tab: "access", text: outside });
  return out;
}

/** What is wrong with a visit's access, for the start checklist (17 Nov 2026). */
export function accessProblemText(status: string | null): string {
  return status === "pending"
    ? "Get the pass approved, or add an approved pass valid on the visit day."
    : status === "rejected"
      ? "The pass was rejected: add one that is approved."
      : status === "expired"
        ? "The pass runs out before the visit day: add a new one."
        : "Add a pass valid on the visit day.";
}

/**
 * Where a new pass starts (17 Nov 2026): approved when it is for one of the
 * property's access rules, otherwise waiting for approval. The coordinator
 * can still pick another status.
 */
export const defaultPassStatus = (accessRuleId: string | null): AccessStatus => (accessRuleId ? "approved" : "pending");

/** A pass's status: one from before statuses (none stored) counts as approved, as it did. */
export const passStatus = (p: { status?: AccessStatus | null }): AccessStatus => p.status ?? "approved";

/**
 * A visit's access from its passes (17 Nov 2026), so nobody sets a status,
 * date and note apart from the pass they describe. An approved pass with no
 * end date, or valid on the visit day, approves it; then a pass marked not
 * required; then one still pending; then a rejected one; approved passes
 * that all run out before the day (or marked expired) leave it expired. No
 * pass is pending when the property asks for one, else not required.
 */
export function accessFromPasses(
  passes: Array<{ id: string; validUntil: string | null; uploadedAt: string; status?: AccessStatus | null }>,
  visitDay: string,
  propertyNeedsPass: boolean,
): { status: AccessStatus; validUntil: string | null; documentId: string | null } {
  const newest = [...passes].sort((a, b) => (a.uploadedAt < b.uploadedAt ? 1 : -1));
  const latestOf = (list: typeof newest) => list.reduce<string | null>((max, p) => (p.validUntil && (!max || p.validUntil > max) ? p.validUntil : max), null);
  const valid = newest.filter((p) => passStatus(p) === "approved" && (p.validUntil === null || p.validUntil >= visitDay));
  if (valid.length) {
    const open = valid.some((p) => p.validUntil === null);
    return { status: "approved", validUntil: open ? null : latestOf(valid), documentId: valid[0].id };
  }
  for (const status of ["not_required", "pending", "rejected"] as const) {
    const these = newest.filter((p) => passStatus(p) === status);
    if (these.length) return { status, validUntil: latestOf(these), documentId: these[0].id };
  }
  if (newest.length) return { status: "expired", validUntil: latestOf(newest), documentId: newest[0].id };
  return { status: propertyNeedsPass ? "pending" : "not_required", validUntil: null, documentId: null };
}
export type VisitAction = z.infer<typeof visitActionSchema>;
