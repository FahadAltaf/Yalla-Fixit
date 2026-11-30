import type { SupabaseClient } from "@supabase/supabase-js";

/*
  29 Nov 2026 (Sami): the property TEST Unit 2911 got three contracts with
  overlapping periods and nobody was told. A contract that is not over
  (signed, waiting for its payment, active, on hold) on the same property,
  whose period -- to its early termination date when it has one -- shares a
  day with the one being made, is an overlap. A renewal starts the day after
  the old one ends, so it is not one.

  A warning, not a refusal: a replaced contract can end on the day its
  replacement starts, and the team decides.
*/

type Row = Record<string, unknown>;

export interface ContractOverlap {
  id: string;
  number: string;
  startDate: string;
  endDate: string;
  status: string;
}

const LIVE = ["signed", "pending_client_signature", "pending_internal_signature", "pending_initial_payment", "active", "on_hold"];

export async function overlappingContracts(
  admin: SupabaseClient,
  input: { propertyId: string | null; startDate: string | null | undefined; endDate: string | null | undefined; excludeContractId?: string | null; excludeSubmissionId?: string | null },
): Promise<ContractOverlap[]> {
  const { propertyId, startDate, endDate } = input;
  if (!propertyId || !startDate || !endDate) return [];
  const { data, error } = await admin
    .from("amc_contracts")
    .select("id, submission_id, contract_number, proposal_number, start_date, end_date, termination_effective_on, status")
    .eq("property_id", propertyId)
    .in("status", LIVE)
    .lte("start_date", endDate)
    .limit(50);
  if (error) return [];
  return ((data ?? []) as Row[])
    .filter((c) => String(c.id) !== input.excludeContractId && String(c.submission_id) !== input.excludeSubmissionId)
    .map((c) => {
      const end = typeof c.termination_effective_on === "string" && c.termination_effective_on < String(c.end_date) ? c.termination_effective_on.slice(0, 10) : String(c.end_date);
      return { id: String(c.id), number: String(c.contract_number ?? c.proposal_number ?? ""), startDate: String(c.start_date), endDate: end, status: String(c.status) };
    })
    .filter((c) => c.startDate <= endDate && c.endDate >= startDate);
}

const dmy = (iso: string) => iso.split("-").reverse().join("/");

/** "It overlaps AMC-C-2026-0003 (01/12/2026 to 30/11/2027) on the same property. …" */
export function overlapWarning(overlaps: ContractOverlap[]): string | null {
  if (!overlaps.length) return null;
  const list = overlaps.map((o) => `${o.number} (${dmy(o.startDate)} to ${dmy(o.endDate)})`).join(", ");
  return `Its period overlaps ${overlaps.length === 1 ? "contract" : "contracts"} ${list} on the same property. Check the dates, or end the other contract first.`;
}
