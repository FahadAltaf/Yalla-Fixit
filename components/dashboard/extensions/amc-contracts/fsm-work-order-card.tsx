"use client";

import { useCallback, useEffect, useState } from "react";
import { Database, Loader2, RefreshCw, Send } from "lucide-react";
import { toast } from "sonner";

import { SubmitButton } from "@/components/dashboard/shared/kaizen-states";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { amcFresh, amcRequest } from "@/lib/amc/http-cache";
import type { AmcJobKind } from "@/lib/amc/fsm-work-order";

import { formatDateTime } from "./contract-status";

/*
  The job's Zoho FSM work order and appointment (1-2 Dec 2026, the user).
  A scheduled job is booked in FSM for its crew; a closed one is completed
  there. Shows the numbers, why FSM does not have it when it refused, and a
  button to send it (again). Nothing shows for a job not scheduled yet, or
  while sending is switched off on the server and nothing was sent.
*/

interface FsmJobState {
  migrated: boolean;
  enabled: boolean;
  done: boolean;
  want: "book" | "cancel" | "leave";
  canSend: boolean;
  fsm_work_order_id?: string | null;
  fsm_work_order_name?: string | null;
  fsm_appointment_id?: string | null;
  fsm_appointment_name?: string | null;
  fsm_completed_at?: string | null;
  fsm_synced_at?: string | null;
  fsm_sync_error?: string | null;
}

type SendResult = {
  ok: boolean;
  state?: string;
  message?: string;
  note?: string;
  workOrderName?: string | null;
  appointmentName?: string | null;
  completed?: boolean;
};

/* Something FSM should have that it does not: a closed job not completed there, or a scheduled one not booked. */
const owedOf = (s: FsmJobState) => (s.done ? !s.fsm_completed_at : s.want === "book" ? !(s.fsm_appointment_name ?? s.fsm_appointment_id) : false);

/* After a change on the page, FSM is written in the background (after the answer): look again this often, this many times. */
const WAIT_MS = 3000;
const WAIT_TRIES = 10;

const SENT: Record<string, string> = {
  booked: "Booked in Zoho FSM",
  rescheduled: "Moved in Zoho FSM",
  cancelled: "Cancelled in Zoho FSM",
  unchanged: "Zoho FSM already has it",
  skipped: "Nothing to send to Zoho FSM",
};

/**
 * The job's FSM work order number beside its own in the page header
 * (2 Dec 2026, the user: "should we also show with planned visit tag?"),
 * so the team can find it in FSM without opening the Job sheet. Shown only
 * once FSM made it: the number is FSM's, never one the portal makes up.
 */
export function FsmWorkOrderBadge({ kind, id, refreshKey = 0 }: { kind: AmcJobKind; id: string; refreshKey?: number }) {
  const [state, setState] = useState<FsmJobState | null>(null);
  const url = `/api/amc-fsm-jobs/${kind}/${id}`;
  useEffect(() => {
    let current = true;
    amcRequest<FsmJobState>(url).then(
      (s) => current && setState(s),
      () => current && setState(null),
    );
    return () => {
      current = false;
    };
  }, [url, refreshKey]);
  const workOrder = state?.migrated ? (state.fsm_work_order_name ?? null) : null;
  if (!workOrder) return null;
  const appointment = state?.fsm_appointment_name ?? null;
  return (
    <Badge variant="outline" className="tabular-nums" title={`Zoho FSM work order ${workOrder}${appointment ? `, appointment ${appointment}` : ""}`}>
      FSM {workOrder}
    </Badge>
  );
}

export function FsmWorkOrderCard({ kind, id, refreshKey = 0 }: { kind: AmcJobKind; id: string; refreshKey?: number }) {
  const [state, setState] = useState<FsmJobState | null>(null);
  const [busy, setBusy] = useState(false);
  /*
    3 Dec 2026: closing (or booking) answers before FSM is written, so the
    first read straight after said "Not completed in Zoho FSM yet" and
    offered Send again while the send was still going. After a change on
    the page (refreshKey moved), it says it is sending and looks again.
  */
  const [waiting, setWaiting] = useState(false);
  const url = `/api/amc-fsm-jobs/${kind}/${id}`;

  const load = useCallback(() => amcFresh(() => amcRequest<FsmJobState>(url)), [url]);
  useEffect(() => {
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let tries = 0;
    const read = () =>
      load().then(
        (s) => {
          if (!current) return;
          setState(s);
          const pending = refreshKey > 0 && Boolean(s?.migrated && s.enabled && !s.fsm_sync_error && owedOf(s)) && tries < WAIT_TRIES;
          setWaiting(pending);
          if (pending) {
            tries += 1;
            timer = setTimeout(read, WAIT_MS);
          }
        },
        () => {
          if (!current) return;
          setState(null);
          setWaiting(false);
        },
      );
    void read();
    return () => {
      current = false;
      if (timer) clearTimeout(timer);
    };
  }, [load, refreshKey]);

  if (!state || !state.migrated) return null;
  const workOrder = state.fsm_work_order_name ?? state.fsm_work_order_id ?? null;
  const appointment = state.fsm_appointment_name ?? state.fsm_appointment_id ?? null;
  const completed = Boolean(state.fsm_completed_at);
  const owed = owedOf(state);
  if (!workOrder && !(state.enabled && owed)) return null;

  const send = async () => {
    setBusy(true);
    try {
      const r = await amcRequest<SendResult>(url, { method: "POST" });
      if (!r.ok) toast.error(r.message ?? "Zoho FSM did not take it.");
      else if (state.done) toast.success(`${r.completed ? "Completed" : "Sent"} in Zoho FSM as ${r.workOrderName ?? "a work order"}${r.note ? `. ${r.note}` : ""}`);
      else toast.success(`${SENT[r.state ?? ""] ?? "Sent to Zoho FSM"}${r.appointmentName ? ` (${r.appointmentName})` : ""}${r.message ? `. ${r.message}` : ""}`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Zoho FSM did not take it.");
    } finally {
      setBusy(false);
      setState(await load().catch(() => state));
    }
  };

  const again = Boolean(workOrder || state.fsm_sync_error);
  const sendButton = state.canSend ? (
    <SubmitButton
      size="sm"
      variant="outline"
      pending={busy}
      pendingLabel="Sending…"
      icon={again ? <RefreshCw className="size-4" /> : <Send className="size-4" />}
      onClick={() => void send()}
    >
      {again ? "Send to FSM again" : "Send to FSM"}
    </SubmitButton>
  ) : null;

  if (waiting && owed && !state.fsm_sync_error) {
    return (
      <div className="bg-muted/30 text-muted-foreground flex items-center gap-2 rounded-lg border px-3 py-2.5 text-sm" role="status">
        <Loader2 className="size-4 animate-spin" />
        {state.done ? "Completing in Zoho FSM…" : "Booking in Zoho FSM…"}
        {workOrder ? <span className="tabular-nums">({workOrder})</span> : null}
      </div>
    );
  }

  if (state.fsm_sync_error || (owed && state.enabled)) {
    const title = state.fsm_sync_error
      ? "Zoho FSM did not take the last change"
      : state.done
        ? workOrder
          ? `Not completed in Zoho FSM yet (${workOrder})`
          : "Not in Zoho FSM yet"
        : "Not booked in Zoho FSM yet";
    const description =
      state.fsm_sync_error ??
      (state.done
        ? "The closed job is completed in FSM: covered work at AED 0 and not chargeable, extra work priced."
        : "A job with a date and a crew is booked in FSM for that crew, so it is in their FSM app.");
    return (
      <Alert variant={state.fsm_sync_error ? "warning" : "default"}>
        <Database className={state.fsm_sync_error ? "text-warning" : undefined} />
        <AlertTitle>{title}</AlertTitle>
        <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
          <span>
            {description}
            {workOrder && state.fsm_sync_error ? (
              <span className="text-muted-foreground">
                {" "}
                In FSM as {workOrder}
                {appointment ? `, appointment ${appointment}` : ""}.
              </span>
            ) : null}
          </span>
          {sendButton}
        </AlertDescription>
      </Alert>
    );
  }

  return (
    <div className="bg-muted/30 flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3 py-2.5 text-sm">
      <span className="flex items-center gap-2">
        <Database className="text-success size-4" />
        <span>
          In Zoho FSM as <span className="font-medium tabular-nums">{workOrder}</span>
          {appointment ? (
            <>
              {" "}
              · appointment <span className="font-medium tabular-nums">{appointment}</span>
            </>
          ) : null}
          <span className="text-muted-foreground">
            {completed ? " · completed" : appointment ? " · booked for the crew" : ""}
            {state.fsm_synced_at ? ` · ${formatDateTime(state.fsm_synced_at)}` : ""}
          </span>
        </span>
      </span>
    </div>
  );
}
