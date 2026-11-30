"use client";

import { useEffect, useState } from "react";
import { CalendarCheck, CalendarX2, MoveLeft, Undo2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import DateSelect from "@/components/ui/date-select";
import { amcFresh } from "@/lib/amc/http-cache";
import { isLeadTimeWarning } from "@/lib/amc/lead-time";
import { PLANNABLE_STATUSES, addDays } from "@/lib/amc/ppm";
import { scheduleService, type VisitRecord } from "@/modules/amc-contracts/schedule-service";

import { formatContractDate } from "./contract-status";
import { slotDate } from "./visit-status";

/*
  What an early termination does to the schedule (30 Nov 2026, the user:
  "show the impact of the schedule when we terminate, and allow the user to
  change a visit date"). The rule is the one applying uses: a planned visit
  whose service window starts on or after the termination date is called
  off. One that is called off, or planned on or after that date, can be
  moved to a day before it.

  A move is only noted here; it is made when the dialog is saved (the
  user: "whenever I save changes then move the date, otherwise not").
  Cancelling the dialog moves nothing.
*/

export const MOVE_REASON = "Moved before the contract's early termination";

/** Visit id -> the day it moves to when the dialog is saved. */
export type PendingMoves = Record<string, string>;

/** The day a visit happens: its slot when placed, its target otherwise. */
const dayOf = (v: VisitRecord) => (v.scheduledStart ? slotDate(v.scheduledStart) : v.targetDate);
const servicesOf = (v: VisitRecord) => v.lines.map((l) => l.serviceLabel).join(", ") || "No services";

/**
 * Makes the noted moves, one at a time, when the dialog is saved. A day
 * inside a property's access notice asks first (askLeadTime); declining or
 * a refusal stops there and says which visit, the rest unmoved.
 */
export async function applyPendingMoves(
  moves: PendingMoves,
  send: (visitId: string, date: string, insideLeadTime: boolean) => Promise<unknown>,
  askLeadTime: (message: string) => Promise<boolean>,
): Promise<number> {
  let moved = 0;
  for (const [visitId, date] of Object.entries(moves)) {
    try {
      await send(visitId, date, false);
    } catch (e) {
      const message = e instanceof Error ? e.message : "";
      if (!isLeadTimeWarning(message)) throw e;
      if (!(await askLeadTime(message))) throw new Error("Stopped: a visit inside the access notice was not moved.");
      await send(visitId, date, true);
    }
    moved += 1;
  }
  return moved;
}

export function TerminationImpact({
  contractId,
  effectiveOn,
  appliedOn = null,
  canMove,
  allowCalledOff = false,
  pending,
  onPendingChange,
}: {
  contractId: string;
  /** The day it takes effect, as the dialog has it now. */
  effectiveOn: string | null;
  /** Already applied (Change): the visits it called off on that day count as planned again. */
  appliedOn?: string | null;
  canMove: boolean;
  /** Change (30 Nov 2026): a visit this termination already called off can be noted to move too. */
  allowCalledOff?: boolean;
  pending: PendingMoves;
  onPendingChange: (next: PendingMoves) => void;
}) {
  const [visits, setVisits] = useState<VisitRecord[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [moving, setMoving] = useState<string | null>(null);
  const [day, setDay] = useState("");

  useEffect(() => {
    let current = true;
    amcFresh(() => scheduleService.contractSchedule(contractId)).then(
      (r) => {
        if (!current) return;
        setVisits(r.visits);
        setError(null);
      },
      (e) => {
        if (current) setError(e instanceof Error ? e.message : "Could not read the schedule.");
      },
    );
    return () => {
      current = false;
    };
  }, [contractId]);

  if (!effectiveOn) return null;
  if (error) return <p className="text-muted-foreground text-xs">The schedule could not be read: {error}</p>;
  if (!visits) return <p className="text-muted-foreground text-xs">Reading the schedule…</p>;

  const calledOffByIt = appliedOn ? `Contract ends ${appliedOn} (early termination)` : null;
  const live = visits.filter((v) => PLANNABLE_STATUSES.includes(v.status) || (calledOffByIt !== null && v.status === "cancelled" && v.statusReason === calledOffByIt));
  /* Before the day it ends now and the day it will end, whichever is first. */
  const lastDay = addDays(appliedOn && appliedOn < effectiveOn ? appliedOn : effectiveOn, -1);
  const noted = (v: VisitRecord) => Boolean(pending[v.id]) && pending[v.id] <= lastDay;
  const calledOff = live.filter((v) => v.windowStart >= effectiveOn);
  const kept = live.filter((v) => v.windowStart < effectiveOn);
  /* Kept by its window, but planned on or after the last day: it would happen after the contract ended. */
  const late = kept.filter((v) => dayOf(v) >= effectiveOn);
  const affected = [...late, ...calledOff].sort((a, b) => dayOf(a).localeCompare(dayOf(b)));
  const movingCount = affected.filter(noted).length;
  const stays = kept.length - late.length + movingCount;
  const goes = calledOff.filter((v) => !noted(v)).length;

  const note = (id: string) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day > lastDay) return;
    onPendingChange({ ...pending, [id]: day });
    setMoving(null);
    setDay("");
  };
  const unnote = (id: string) => {
    const next = { ...pending };
    delete next[id];
    onPendingChange(next);
  };

  return (
    <div className="grid gap-2">
      <p className="text-sm font-medium">What happens to the schedule</p>
      <div className="grid gap-2 sm:grid-cols-2">
        <div className="bg-muted/30 flex items-center gap-3 rounded-lg border px-3 py-2.5">
          <CalendarCheck className="text-success size-4 shrink-0" />
          <span className="text-sm">
            <span className="font-medium tabular-nums">{stays}</span> {stays === 1 ? "visit stays" : "visits stay"}
            <span className="text-muted-foreground block text-xs">
              Up to {formatContractDate(lastDay)}
              {movingCount ? `, ${movingCount} moved earlier when you save` : ""}
            </span>
          </span>
        </div>
        <div className={`flex items-center gap-3 rounded-lg border px-3 py-2.5 ${goes ? "border-warning/40 bg-warning/5" : "bg-muted/30"}`}>
          <CalendarX2 className={`size-4 shrink-0 ${goes ? "text-warning" : "text-muted-foreground"}`} />
          <span className="text-sm">
            <span className="font-medium tabular-nums">{goes}</span> {goes === 1 ? "visit is called off" : "visits are called off"}
            <span className="text-muted-foreground block text-xs">From {formatContractDate(effectiveOn)}, not counted or done</span>
          </span>
        </div>
      </div>
      {affected.length ? (
        /* A small scrolling box (30 Nov 2026, the user): a long schedule does not stretch the dialog. */
        <ul className="bg-muted/20 max-h-44 divide-y overflow-y-auto overscroll-contain rounded-lg border">
          {affected.map((v) => {
            const isLate = !calledOff.includes(v);
            const movable = canMove && (PLANNABLE_STATUSES.includes(v.status) || (v.status === "cancelled" && allowCalledOff));
            const to = noted(v) ? pending[v.id] : null;
            return (
              <li key={v.id} className="grid gap-1.5 px-3 py-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="min-w-0 text-xs leading-snug">
                    <span className="font-medium">Visit {v.visitNo}</span>
                    <span className="text-muted-foreground"> · {formatContractDate(dayOf(v))} · {servicesOf(v)}</span>
                    <span className={`block ${to ? "text-success" : isLate ? "text-warning" : "text-muted-foreground"}`}>
                      {to
                        ? `Moves to ${formatContractDate(to)} when you save`
                        : isLate
                          ? "Kept, but planned after the contract ends: move it earlier"
                          : v.status === "cancelled"
                            ? allowCalledOff
                              ? "Called off now: move it earlier to keep it"
                              : "Called off now; planned again if the new date keeps it"
                            : "Called off"}
                    </span>
                  </span>
                  {to ? (
                    <Button size="sm" variant="ghost" onClick={() => unnote(v.id)}>
                      <Undo2 className="size-4" />
                      Keep date
                    </Button>
                  ) : movable && moving !== v.id ? (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        setMoving(v.id);
                        setDay(lastDay);
                      }}
                    >
                      <MoveLeft className="size-4" />
                      Move earlier
                    </Button>
                  ) : null}
                </div>
                {moving === v.id ? (
                  <div className="flex flex-wrap items-end gap-2">
                    <div className="min-w-44 flex-1">
                      <DateSelect id={`move-${v.id}`} value={day} onChange={setDay} max={lastDay} />
                    </div>
                    <Button size="sm" variant="ghost" onClick={() => setMoving(null)}>
                      Cancel
                    </Button>
                    <Button size="sm" disabled={!day || day > lastDay} onClick={() => note(v.id)}>
                      Move to {day ? formatContractDate(day) : "…"}
                    </Button>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="text-muted-foreground text-xs">No planned visit falls on or after {formatContractDate(effectiveOn)}.</p>
      )}
      {movingCount ? <p className="text-muted-foreground text-xs">Nothing is moved until you save; Cancel leaves every visit as it is.</p> : null}
    </div>
  );
}
