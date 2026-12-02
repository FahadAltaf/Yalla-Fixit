"use client";

import { useEffect, useMemo, useState } from "react";
import { CalendarClock, Check, CircleAlert, KeyRound, Search, UserRound } from "lucide-react";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";

import { SubmitButton } from "@/components/dashboard/shared/kaizen-states";
import { useTechnicianLogins } from "@/components/dashboard/shared/technician-login";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import type { AvailableInspectors } from "@/lib/server/amc/visits";
import { cn } from "@/lib/utils";
import { visitsService } from "@/modules/amc-contracts/visits-service";
import { formatDubaiShort } from "@/lib/amc/dubai-clock";

/** As the server takes a site visit to last (SITE_VISIT_MINUTES). */
const VISIT_MINUTES = 60;
/* A filter box once the list is longer than this. */
const FILTER_FROM = 8;

type Person = { id: string; name: string; email: string | null };

/*
  "18 Nov at 10:00", in the browser's own time: the date and time fields
  above it are, so the two always read the same (16 Nov 2026). Both are
  Dubai time from 26 Nov 2026 (lib/amc/dubai-clock), as the server is.
*/
const whenLabel = (iso: string) => formatDubaiShort(iso).replace(/ (\d{2}:\d{2})$/, " at $1");

/**
 * Who inspects a site visit (13-16 Nov 2026), found as a visit's crew is:
 * pick the date and time, press Find available inspectors, and pick from
 * the people who can inspect then (technicians first, then the rest of the
 * team). Nothing is read when the dialog opens; the button makes one
 * request. DEV-490 (2 Dec 2026, as the crew picker): someone already booked
 * then (AMC work, live jobs, other site visits) is listed, marked with what
 * they are on, and can still be picked; someone on leave is listed but
 * can't be. A technician with no login gets one first (their FSM email, the
 * Inspector role), with the email and password to hand over.
 *
 * `onReadyChange` says whether the chosen inspector has been checked at the
 * time shown and is not on leave then; a booking screen holds its save until it is. Shown as
 * "Inspector"; the record still calls it the assessor.
 */
export function AssessorPicker({
  value,
  onChange,
  people,
  scheduledAt,
  ignoreAssessmentId = null,
  onReadyChange,
  disabled = false,
}: {
  value: string | null;
  onChange: (userId: string, name: string) => void;
  /** The team, to name the inspector already chosen before anything is searched. */
  people: Person[];
  /** The visit's time (ISO). */
  scheduledAt: string | null;
  /** The visit being edited, so its own booking is not counted as a clash. */
  ignoreAssessmentId?: string | null;
  onReadyChange?: (ready: boolean) => void;
  disabled?: boolean;
}) {
  const { createLogins, dialogs } = useTechnicianLogins();
  const [searching, setSearching] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  /* The last answer, and the time it was for: a different time needs a new search. */
  const [found, setFound] = useState<{ at: string; result: AvailableInspectors } | null>(null);
  const [filter, setFilter] = useState("");
  const [creating, setCreating] = useState<string | null>(null);
  /* Names learned here (a pick, a login just made), for the card. */
  const [names, setNames] = useState<Record<string, string>>({});

  const fresh = found && scheduledAt && found.at === scheduledAt ? found.result : null;
  /* Everyone listed who can be given the visit (not on leave), with what each is already booked on then. */
  const bookedOf = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const p of fresh?.staff ?? []) map.set(p.id, p.booked);
    for (const t of fresh?.technicians ?? []) if (t.userId && !t.onLeave) map.set(t.userId, t.booked);
    return map;
  }, [fresh]);
  const chosenPickable = Boolean(value && fresh && bookedOf.has(value));
  const chosenBooked = value && chosenPickable ? (bookedOf.get(value) ?? []) : [];
  useEffect(() => {
    onReadyChange?.(chosenPickable);
  }, [chosenPickable, onReadyChange]);

  const warnBooked = (name: string, booked: string[]) => {
    if (booked.length) toast.warning(`${name} is already booked then`, { description: `${booked.join(" · ")}. Check their other booking before you save.` });
  };

  const find = async () => {
    if (!scheduledAt) return;
    setSearching(true);
    setFailed(null);
    setFilter("");
    try {
      const result = await visitsService.availableInspectors(scheduledAt, VISIT_MINUTES, { ignoreAssessmentId, currentUserId: value });
      setFound({ at: scheduledAt, result });
    } catch (e) {
      setFailed(e instanceof Error ? e.message : "Could not check who is free.");
    } finally {
      setSearching(false);
    }
  };

  const pickTechnician = async (t: AvailableInspectors["technicians"][number]) => {
    if (t.onLeave) return;
    if (t.userId) {
      const id = t.userId;
      setNames((n) => ({ ...n, [id]: t.name }));
      warnBooked(t.name, t.booked);
      return onChange(id, t.name);
    }
    setCreating(t.fsmId);
    try {
      const made = await createLogins([{ fsmId: t.fsmId, name: t.name, email: t.email }]);
      const userId = made?.[0]?.userId;
      if (!userId) return;
      /* Free when found, and now with a login: kept in the answer so the choice reads as checked. */
      setFound((f) =>
        f ? { ...f, result: { ...f.result, technicians: f.result.technicians.map((x) => (x.fsmId === t.fsmId ? { ...x, userId, login: "ready" as const } : x)) } } : f,
      );
      setNames((n) => ({ ...n, [userId]: t.name }));
      warnBooked(t.name, t.booked);
      onChange(userId, t.name);
    } finally {
      setCreating(null);
    }
  };

  const q = filter.trim().toLowerCase();
  const match = (name: string, email: string | null) => !q || name.toLowerCase().includes(q) || (email ?? "").toLowerCase().includes(q);
  /* Free first, then already booked, then on leave; the server's name order within each. */
  const rank = (booked: string[], leave = false) => (leave ? 2 : booked.length ? 1 : 0);
  const techRows = (fresh?.technicians.filter((t) => match(t.name, t.email)) ?? [])
    .map((t, i) => ({ t, i }))
    .sort((a, b) => rank(a.t.booked, a.t.onLeave) - rank(b.t.booked, b.t.onLeave) || a.i - b.i)
    .map(({ t }) => t);
  const staffRows = (fresh?.staff.filter((p) => match(p.name, p.email)) ?? [])
    .map((p, i) => ({ p, i }))
    .sort((a, b) => rank(a.p.booked) - rank(b.p.booked) || a.i - b.i)
    .map(({ p }) => p);
  const total = (fresh?.technicians.length ?? 0) + (fresh?.staff.length ?? 0);
  const freeCount = total - (fresh?.busy ?? 0);

  const chosenName = value
    ? (names[value] ?? people.find((p) => p.id === value)?.name ?? fresh?.technicians.find((t) => t.userId === value)?.name ?? "The inspector chosen")
    : null;
  const chosenStatus = !value ? null : !scheduledAt ? (
    <span className="text-muted-foreground">Pick the date and time first</span>
  ) : !fresh ? (
    <span className="text-muted-foreground">{found ? "The time changed: find again to check" : "Not checked for this time yet"}</span>
  ) : chosenPickable && chosenBooked.length ? (
    <span className="text-warning">Already booked then: {chosenBooked.join(" · ")}</span>
  ) : chosenPickable ? (
    <span className="text-success inline-flex items-center gap-1">
      <Check className="size-3.5" aria-hidden />
      Free on {whenLabel(scheduledAt)}
    </span>
  ) : fresh.technicians.some((t) => t.userId === value && t.onLeave) ? (
    <span className="text-danger">On leave on {whenLabel(scheduledAt)}: pick someone else</span>
  ) : fresh.currentBusy.length ? (
    <span className="text-danger">Busy then: {fresh.currentBusy.join(" · ")}</span>
  ) : (
    <span className="text-danger">Not free on {whenLabel(scheduledAt)}: pick someone below</span>
  );

  const row = (key: string, selected: boolean, onPick: () => void, title: React.ReactNode, sub: React.ReactNode, working = false, blocked = false) => (
    <li key={key}>
      <button
        type="button"
        onClick={onPick}
        disabled={disabled || blocked || creating !== null}
        aria-pressed={selected}
        className={cn(
          "flex w-full items-center gap-3 px-3 py-2.5 text-left text-sm transition-colors disabled:cursor-not-allowed disabled:opacity-60",
          selected ? "bg-brand-50" : "hover:bg-muted/50",
        )}
      >
        <span
          aria-hidden
          className={cn(
            "flex size-4 shrink-0 items-center justify-center rounded-full border",
            selected ? "border-brand bg-brand text-white" : "border-muted-foreground/40",
          )}
        >
          {selected ? <Check className="size-2.5" strokeWidth={3} /> : null}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-1.5">{title}</span>
          <span className="text-muted-foreground block truncate text-xs">{working ? "Creating the login…" : sub}</span>
        </span>
      </button>
    </li>
  );

  return (
    <div className="grid gap-2">
      {dialogs}

      {/* The choice as it stands, and whether it has been checked for this time. */}
      <div className="flex items-center gap-3 rounded-lg border px-3 py-2.5">
        <span
          aria-hidden
          className={cn(
            "flex size-9 shrink-0 items-center justify-center rounded-md border [&_svg]:size-4",
            chosenPickable ? "border-brand/30 bg-brand-50 text-brand" : "bg-muted/50 text-muted-foreground",
          )}
        >
          <UserRound />
        </span>
        <span className="min-w-0 flex-1">
          <span className={cn("block truncate font-medium", !chosenName && "text-muted-foreground font-normal")}>{chosenName ?? "No inspector chosen yet"}</span>
          {chosenStatus ? <span className="block text-xs">{chosenStatus}</span> : null}
        </span>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-muted-foreground min-w-0 flex-1 text-xs" role="status">
          {searching
            ? scheduledAt
              ? `Checking who is free on ${whenLabel(scheduledAt)}…`
              : "Checking…"
            : fresh && scheduledAt
              ? `${freeCount} free on ${whenLabel(scheduledAt)}${fresh.busy ? ` · ${fresh.busy} already booked or on leave, marked below` : ""}`
              : "Find who is free at this date and time, then pick one."}
        </p>
        <SubmitButton
          type="button"
          size="sm"
          variant="outline"
          pending={searching}
          pendingLabel="Finding…"
          icon={<Search className="size-4" />}
          disabled={disabled || !scheduledAt || creating !== null}
          onClick={() => void find()}
        >
          {fresh ? "Find again" : "Find available inspectors"}
        </SubmitButton>
      </div>

      {failed && !searching ? (
        <Alert variant="danger">
          <CircleAlert aria-hidden />
          <AlertTitle>Could not check who is free</AlertTitle>
          <AlertDescription>{failed}</AlertDescription>
        </Alert>
      ) : null}

      {searching ? (
        <ul className="divide-y rounded-lg border" aria-label="Finding available inspectors" aria-busy>
          {[0, 1, 2, 3].map((i) => (
            <li key={i} className="flex items-center gap-3 px-3 py-2.5">
              <Skeleton className="size-4 rounded-full" />
              <span className="grid flex-1 gap-1.5">
                <Skeleton className="h-4 w-40" />
                <Skeleton className="h-3 w-56" />
              </span>
            </li>
          ))}
        </ul>
      ) : fresh && scheduledAt ? (
        total === 0 ? (
          <p className="text-muted-foreground rounded-lg border border-dashed px-3 py-4 text-center text-sm">
            Nobody can inspect on {whenLabel(scheduledAt)}. Try another time.
          </p>
        ) : (
          <div className="grid gap-2">
            {total > FILTER_FROM ? (
              <div className="relative">
                <Search className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2" aria-hidden />
                <Input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Search by name or email" className="ps-9" aria-label="Search the inspectors" />
              </div>
            ) : null}
            <div className="max-h-72 overflow-y-auto overscroll-contain rounded-lg border">
              {techRows.length ? (
                <>
                  <p className="bg-card text-muted-foreground sticky top-0 z-10 border-b px-3 py-1.5 text-xs font-medium">Technicians</p>
                  <ul className="divide-y">
                    {techRows.map((t) =>
                      row(
                        t.fsmId,
                        Boolean(value && t.userId === value),
                        () => void pickTechnician(t),
                        <>
                          <span className="font-medium">{t.name}</span>
                          {t.onLeave ? (
                            <Badge variant="outline" className="border-danger/40 text-danger font-normal">
                              On leave
                            </Badge>
                          ) : t.booked.length ? (
                            <Badge variant="outline" className="border-warning/40 text-warning font-normal" title={t.booked.join("\n")}>
                              <CalendarClock className="size-3" />
                              Already booked
                            </Badge>
                          ) : null}
                          {t.login === "none" && !t.onLeave ? (
                            <Badge variant="outline" className="border-warning/40 text-warning font-normal" title="Picking them creates a mobile login">
                              <KeyRound className="size-3" />
                              No login
                            </Badge>
                          ) : null}
                        </>,
                        t.onLeave
                          ? "On leave then: can't be given the visit"
                          : t.booked.length
                            ? t.booked.join(" · ")
                            : t.login === "none"
                              ? "A login is made when you pick them"
                              : (t.email ?? "Technician"),
                        creating === t.fsmId,
                        t.onLeave,
                      ),
                    )}
                  </ul>
                </>
              ) : null}
              {staffRows.length ? (
                <>
                  <p className={cn("bg-card text-muted-foreground sticky top-0 z-10 border-b px-3 py-1.5 text-xs font-medium", techRows.length > 0 && "border-t")}>
                    Other staff
                  </p>
                  <ul className="divide-y">
                    {staffRows.map((p) =>
                      row(
                        p.id,
                        value === p.id,
                        () => {
                          setNames((n) => ({ ...n, [p.id]: p.name }));
                          warnBooked(p.name, p.booked);
                          onChange(p.id, p.name);
                        },
                        <>
                          <span className="font-medium">{p.name}</span>
                          {p.booked.length ? (
                            <Badge variant="outline" className="border-warning/40 text-warning font-normal" title={p.booked.join("\n")}>
                              <CalendarClock className="size-3" />
                              Already booked
                            </Badge>
                          ) : null}
                        </>,
                        p.booked.length ? p.booked.join(" · ") : (p.email ?? "Staff"),
                      ),
                    )}
                  </ul>
                </>
              ) : null}
              {!techRows.length && !staffRows.length ? (
                <p className="text-muted-foreground px-3 py-4 text-center text-sm">Nobody matches “{filter}”.</p>
              ) : null}
            </div>
          </div>
        )
      ) : null}
    </div>
  );
}
