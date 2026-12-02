import { NextRequest, NextResponse } from "next/server";

import { additionalWorkOwner } from "@/lib/server/amc/additional-works";
import { callOutOwner } from "@/lib/server/amc/call-outs";
import { contractErrorResponse, requireContractAccess } from "@/lib/server/amc/contract-access";
import { UUID, fieldWorkRights } from "@/lib/server/amc/field-work-access";
import { TABLE, amcFsmJobsEnabled, previewAmcJobWorkOrder, syncAmcJobBooking, syncAmcJobToFsm } from "@/lib/server/amc/fsm-work-orders";
import { visitOwner } from "@/lib/server/amc/job-sheets";
import { DONE_VISIT_STATUSES, bookingWant, type AmcJobKind } from "@/lib/amc/fsm-work-order";

/*
  An AMC job's FSM work order and appointment (1-2 Dec 2026):

  GET              where it stands: its work order and appointment, or why
                   FSM does not have them
  GET ?preview=1   the work order it would send, built with FSM reads only
  POST             send it again: a closed job completed in FSM, a
                   scheduled one booked (or moved) for its crew
*/

const done = (kind: AmcJobKind, status: string) =>
  kind === "ppm" ? (DONE_VISIT_STATUSES as readonly string[]).includes(status) : kind === "call_out" ? status === "closed" : ["completed", "invoiced", "paid"].includes(status);

const KINDS: readonly AmcJobKind[] = ["ppm", "call_out", "additional_work"];
type Params = { params: Promise<{ kind: string; id: string }> };
const notFound = () => NextResponse.json({ error: "Not found." }, { status: 404 });

async function gateFor(kindParam: string, id: string) {
  const gate = await requireContractAccess();
  if (!gate.ok) return { response: gate.response };
  if (!(KINDS as readonly string[]).includes(kindParam) || !UUID.test(id)) return { response: notFound() };
  const kind = kindParam as AmcJobKind;
  const scope = kind === "ppm" ? await visitOwner(gate.admin, id) : kind === "call_out" ? await callOutOwner(gate.admin, id) : await additionalWorkOwner(gate.admin, id);
  const rights = fieldWorkRights(gate, kind === "ppm" ? "visits" : kind === "call_out" ? "call_outs" : "additional_works", scope.ownerId);
  if (!scope.found || !rights.view) return { response: notFound() };
  return { gate, kind, rights };
}

export async function GET(req: NextRequest, ctx: Params) {
  const { kind: kindParam, id } = await ctx.params;
  try {
    const { gate, kind, rights, response } = await gateFor(kindParam, id);
    if (!gate) return response;
    if (req.nextUrl.searchParams.get("preview") === "1") return NextResponse.json(await previewAmcJobWorkOrder(gate.admin, kind, id), { headers: { "Cache-Control": "no-store" } });
    const { data: row } = await gate.admin.from(TABLE[kind]).select("*").eq("id", id).maybeSingle<Record<string, unknown>>();
    const status = String(row?.status ?? "");
    const isDone = done(kind, status);
    /* What FSM should hold now: booked (a date and a crew), cancelled, or left to completion. */
    const want = bookingWant(kind, {
      status,
      start: typeof row?.scheduled_start === "string" ? row.scheduled_start : null,
      end: typeof row?.scheduled_end === "string" ? row.scheduled_end : null,
      technicianIds: Array.isArray(row?.technician_ids) ? (row!.technician_ids as unknown[]).map(String) : [],
      leadTechnicianId: typeof row?.lead_technician_id === "string" ? row.lead_technician_id : null,
    }).action;
    const base = { enabled: amcFsmJobsEnabled(), done: isDone, want };
    if (!row || !("fsm_schedule_key" in row)) return NextResponse.json({ migrated: false, canSend: false, ...base });
    const pick = (k: string) => (typeof row[k] === "string" ? (row[k] as string) : null);
    return NextResponse.json(
      {
        migrated: true,
        canSend: rights.edit,
        ...base,
        fsm_work_order_id: pick("fsm_work_order_id"),
        fsm_work_order_name: pick("fsm_work_order_name"),
        fsm_appointment_id: pick("fsm_appointment_id"),
        fsm_appointment_name: pick("fsm_appointment_name"),
        fsm_completed_at: pick("fsm_completed_at"),
        fsm_synced_at: pick("fsm_synced_at"),
        fsm_sync_error: pick("fsm_sync_error"),
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return contractErrorResponse(error, "Could not read the FSM work order");
  }
}

export async function POST(_req: NextRequest, ctx: Params) {
  const { kind: kindParam, id } = await ctx.params;
  try {
    const { gate, kind, rights, response } = await gateFor(kindParam, id);
    if (!gate) return response;
    if (!rights.edit) return NextResponse.json({ error: "You cannot change this job." }, { status: 403 });
    const actor = { id: gate.userId, label: gate.label };
    const { data: row } = await gate.admin.from(TABLE[kind]).select("status").eq("id", id).maybeSingle<{ status: string }>();
    /* Closed with work done: completed in FSM. Otherwise: booked, moved or cancelled as the schedule stands, sent even if unchanged. */
    const result = done(kind, String(row?.status ?? ""))
      ? await syncAmcJobToFsm(gate.admin, kind, id, actor)
      : await syncAmcJobBooking(gate.admin, kind, id, actor, { force: true });
    return NextResponse.json(result, { status: result.ok ? 200 : result.state === "off" ? 409 : 502 });
  } catch (error) {
    return contractErrorResponse(error, "Could not send the job to FSM");
  }
}
