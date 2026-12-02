import { NextRequest, NextResponse } from "next/server";

import { checklistActionSchema } from "@/lib/amc/ppm-checklist";
import { hasResourceAction } from "@/lib/role-permissions";
import { contractErrorResponse } from "@/lib/server/amc/contract-access";
import { changeTemplate, checklistServices, readTemplates } from "@/lib/server/amc/ppm-checklists";
import { requireResourceAccess } from "@/lib/server/require-access";
import { createAdminServerClient } from "@/lib/supabase/supabase-helpers";
import { ActionType, ResourceType } from "@/types/types";

/**
 * The standard PPM checklist of each service (2 Dec 2026), which every
 * contract copies the first time its list for that service is read.
 *
 * GET  AMC Configuration View: the services with planned visits and every
 *      template item (switched-off ones too). `migrated: false` before
 *      20261203100000.
 * PUT  one change (add, import, update, remove, restore, move): AMC
 *      Configuration Edit. A change reaches contracts not copied yet; a
 *      contract already copied keeps its own list (its tab can reset it).
 */
export async function GET() {
  const gate = await requireResourceAccess(ResourceType.AMC_CONFIG, ActionType.VIEW);
  if (!gate.ok) return gate.response;
  try {
    const admin = await createAdminServerClient();
    const [templates, services] = await Promise.all([readTemplates(admin), checklistServices(admin)]);
    return NextResponse.json(
      { ...templates, services, canEdit: hasResourceAction(gate.access.accessUser, ResourceType.AMC_CONFIG, ActionType.EDIT) },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return contractErrorResponse(error, "Could not load the PPM checklists");
  }
}

export async function PUT(req: NextRequest) {
  const gate = await requireResourceAccess(ResourceType.AMC_CONFIG, ActionType.VIEW);
  if (!gate.ok) return gate.response;
  if (!hasResourceAction(gate.access.accessUser, ResourceType.AMC_CONFIG, ActionType.EDIT)) {
    return NextResponse.json({ error: "You need AMC Configuration: Edit to change the PPM checklists." }, { status: 403 });
  }
  const parsed = checklistActionSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Invalid request" }, { status: 400 });
  try {
    const admin = await createAdminServerClient();
    const profile = gate.access.profile;
    const templates = await changeTemplate(admin, parsed.data, { id: profile.id, label: profile.full_name ?? profile.email ?? null });
    return NextResponse.json({ ...templates, services: await checklistServices(admin), canEdit: true });
  } catch (error) {
    return contractErrorResponse(error, "Could not change the PPM checklist");
  }
}
