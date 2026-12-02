/*
  The hotline and the emergency and non-emergency call outs (1 Dec 2026,
  the user): no unit, no rate and no frequency. Shown together at the top
  as covered, and always in the contract even when nobody ticked them.
  Handyman keeps its hours.
*/
export const ALWAYS_COVERED_SERVICE_IDS = ["helpdesk", "emergency", "non-emergency"] as const;

export function isAlwaysCovered(serviceId: string): boolean {
  return (ALWAYS_COVERED_SERVICE_IDS as readonly string[]).includes(serviceId);
}

type CoveredRow = { serviceId: string; included?: boolean; free?: boolean; units?: number; frequency?: number; basePrice?: number | null; price?: number };

/**
 * The rows with the always-covered services included and free: an existing
 * row is set so where it stands, a missing one is added at the end.
 */
export function withAlwaysCovered<T extends CoveredRow>(rows: readonly T[]): T[] {
  const cover = (row: T) => ({ ...row, included: true, free: true, basePrice: undefined, price: 0 }) as T;
  const out = rows.map((r) => (isAlwaysCovered(r.serviceId) ? cover(r) : r));
  for (const id of ALWAYS_COVERED_SERVICE_IDS) {
    if (!rows.some((r) => r.serviceId === id)) out.push(cover({ serviceId: id, units: 1, frequency: 1 } as T));
  }
  return out;
}

/** The always-covered services first, together, as the contract shows them; the rest in their order. */
export function coveredFirst<T extends { serviceId: string }>(rows: readonly T[]): T[] {
  return [...rows.filter((r) => isAlwaysCovered(r.serviceId)), ...rows.filter((r) => !isAlwaysCovered(r.serviceId))];
}
