import { NextRequest, NextResponse } from "next/server";

import { bookSiteVisitSchema } from "@/lib/amc/enquiries";
import { contractErrorResponse, requireContractAccess } from "@/lib/server/amc/contract-access";
import { bookSiteVisit, listAmcPeople } from "@/lib/server/amc/enquiries";
import { syncAmcScheduleEntry } from "@/lib/server/amc/schedule-link";

/**
 * A site visit booked from a client or property page (as Book site visit on
 * an enquiry): GET gives who can be the assessor, POST books it.
 */
export async function GET() {
  const gate = await requireContractAccess();
  if (!gate.ok) return gate.response;
  return NextResponse.json({ people: await listAmcPeople(gate.admin), me: gate.userId }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(req: NextRequest) {
  const gate = await requireContractAccess();
  if (!gate.ok) return gate.response;
  const parsed = bookSiteVisitSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Invalid request" }, { status: 400 });
  try {
    const booked = await bookSiteVisit(gate.admin, parsed.data, { id: gate.userId, label: gate.label });
    /* On the inspector's row of the Scheduling board (2 Dec 2026). */
    await syncAmcScheduleEntry(gate.admin, "site_visit", booked.assessmentId, gate.userId);
    return NextResponse.json(booked, { status: 201 });
  } catch (error) {
    return contractErrorResponse(error, "Could not book the site visit");
  }
}
