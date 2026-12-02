import { NextRequest, NextResponse } from "next/server";

import { canOperateContract } from "@/lib/amc/access";
import { checklistActionSchema } from "@/lib/amc/ppm-checklist";
import { contractErrorResponse, requireContractAccess, requireManagedContract } from "@/lib/server/amc/contract-access";
import { changeContractChecklist, contractChecklistView } from "@/lib/server/amc/ppm-checklists";

/**
 * A contract's own PPM checklists (2 Dec 2026): each of its services with
 * planned visits and the items its technicians tick, with a photo where the
 * item asks for one. A service's list is copied from the standard one the
 * first time it is read. Anyone who may read the contract sees it; the
 * contract's owner, an approver or AMC Operations (Edit) changes it, as
 * they change its schedule.
 */
export async function GET(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const gate = await requireContractAccess();
  if (!gate.ok) return gate.response;
  const { id } = await ctx.params;
  try {
    const loaded = await requireManagedContract(gate, id, "read");
    if (!loaded.ok) return loaded.response;
    const view = await contractChecklistView(gate.admin, id, { id: gate.userId, label: gate.label });
    return NextResponse.json({ ...view, canEdit: canOperateContract(gate.actor, loaded.ownerId) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return contractErrorResponse(error, "Could not load the checklists");
  }
}

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const gate = await requireContractAccess();
  if (!gate.ok) return gate.response;
  const { id } = await ctx.params;
  const parsed = checklistActionSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Invalid request" }, { status: 400 });
  try {
    const managed = await requireManagedContract(gate, id, "write");
    /* "write" admits only the contract's owner, an AMC approver or AMC Operations (Edit). */
    if (!managed.ok) return managed.response;
    const view = await changeContractChecklist(gate.admin, id, parsed.data, { id: gate.userId, label: gate.label });
    return NextResponse.json({ ...view, canEdit: true });
  } catch (error) {
    return contractErrorResponse(error, "Could not change the checklist");
  }
}
