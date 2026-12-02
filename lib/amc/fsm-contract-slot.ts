/*
  The signed AMC contract on its Zoho FSM client (1 Dec 2026, the user,
  answering DEV-377: "a separate contract record in FSM", then "client
  contract slots"). FSM has no contract module: the team keeps each client's
  AMC contracts in five slots on the Contact or Company (Contract_N_No,
  Start, End, Value, AMC_N_Status, AMC_N_Renewal), 29 of 75 companies so far.
  The portal fills and keeps the slot of each contract.

  Pure rules here; lib/server/amc/fsm-contract-slot.ts reads and writes FSM.
*/

export const SLOT_NUMBERS = [1, 2, 3, 4, 5] as const;
export type SlotNo = (typeof SLOT_NUMBERS)[number];
export type SlotRecord = "Contacts" | "Companies";

/*
  On Contacts, slot 3 is set up differently in FSM (its status picklist
  reads "Option 1 / Option 2" and its end date is a date-time), so the
  portal leaves it alone there until an FSM admin aligns it.
*/
export const SKIPPED_SLOTS: Record<SlotRecord, readonly SlotNo[]> = { Contacts: [3], Companies: [] };

export interface SlotContract {
  number: string;
  status: string;
  startDate: string | null;
  endDate: string | null;
  /** An early termination or a replacement: the contract's last day when earlier than its end. */
  terminationEffectiveOn: string | null;
  grandTotal: number;
  renewalOutcome: string | null;
}

const LIVE = ["signed", "pending_initial_payment", "active", "on_hold", "not_started"];

/** FSM's AMC status for the contract: Active while it runs or is about to, Inactive once it ended. */
export function slotStatus(status: string): "Active" | "Inactive" {
  return LIVE.includes(status) ? "Active" : "Inactive";
}

/** Renewal or Non-Renewal once the outcome is known; unchanged before. */
export function slotRenewal(outcome: string | null): "Renewal" | "Non-Renewal" | null {
  if (outcome === "renewed" || outcome === "renewed_revised_scope") return "Renewal";
  if (outcome === "not_renewed" || outcome === "lapsed") return "Non-Renewal";
  return null;
}

/** The fields of slot N for the contract. */
export function slotFields(slot: SlotNo, c: SlotContract): Record<string, string | number | null> {
  const end = c.terminationEffectiveOn && c.endDate && c.terminationEffectiveOn < c.endDate ? c.terminationEffectiveOn : c.endDate;
  const fields: Record<string, string | number | null> = {
    [`Contract_${slot}_No__C`]: c.number,
    [`Contract_${slot}_Start_Date__C`]: c.startDate,
    [`Contract_${slot}_End_Date__C`]: end,
    [`Contract_${slot}_Value__C`]: Math.round(c.grandTotal),
    [`AMC_${slot}_Status__C`]: slotStatus(c.status),
  };
  const renewal = slotRenewal(c.renewalOutcome);
  if (renewal) fields[`AMC_${slot}_Renewal__C`] = renewal;
  return fields;
}

/**
 * Which slot holds the contract: the one already carrying its number, else
 * the first empty one. Null when all usable slots hold other contracts.
 */
export function pickSlot(record: Record<string, unknown>, number: string, kind: SlotRecord): SlotNo | null {
  const usable = SLOT_NUMBERS.filter((n) => !SKIPPED_SLOTS[kind].includes(n));
  const holding = usable.find((n) => String(record[`Contract_${n}_No__C`] ?? "").trim() === number);
  if (holding) return holding;
  return usable.find((n) => !String(record[`Contract_${n}_No__C`] ?? "").trim()) ?? null;
}
