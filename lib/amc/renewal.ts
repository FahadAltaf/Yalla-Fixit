/**
 * Renewing an AMC.
 *
 *   Active contract -> renewal proposal (a normal draft, pre-filled) ->
 *   the usual approval, client approval and signature -> activation ->
 *   a NEW contract whose renewed_from_contract_id points back.
 *
 * The old contract is never edited or extended. Nothing is sent
 * automatically. The draft uses the CURRENT settings catalogue (services
 * no longer offered are left out and reported) and goes through the
 * server's current pricing when it is saved.
 *
 * BUSINESS DECISION REQUIRED: base prices are entered per proposal (there
 * is no price list), so the draft starts from the expiring contract's base
 * prices for the team to review. Whether renewals should start from a
 * standard rate card instead is open.
 */
import { defaultEndDate, shiftDays, termMonthsBetween, type ContractEntitlement } from "./contracts";

export interface RenewalSource {
  id: string;
  startDate: string;
  endDate: string;
  customer: Record<string, unknown>;
  property: Record<string, unknown>;
  accountManagers: ReadonlyArray<{ name?: string; phone?: string }>;
  discountPercent: number;
  entitlements: ReadonlyArray<ContractEntitlement>;
}

export interface RenewalDraft {
  property: Record<string, unknown>;
  customer: Record<string, unknown>;
  accountManagers: Array<{ name: string; phone: string }>;
  services: Array<{
    serviceId: string;
    included: boolean;
    units: number;
    frequency: number;
    basePrice: number | null;
    /** Included at no charge last year, and still (29 Nov 2026). */
    free: boolean;
    /** Last year's price carried over: the wizard keeps it rather than repricing on today's card. */
    rateOverride?: boolean;
    rateOverrideReason?: string;
  }>;
  discountPercent: number;
  /** Contracted services the current catalogue no longer offers. */
  droppedServiceIds: string[];
}

/**
 * Pre-fills a renewal proposal. `offeredServiceIds` is the current AMC
 * Settings catalogue for the property type.
 */
export function buildRenewalDraft(
  source: RenewalSource,
  offeredServiceIds: ReadonlyArray<string>,
  /* BRD 5.16: the configured escalation on last year's prices (AMC configuration → Renewals). */
  escalationPercent = 0,
  /* Today (Dubai): a contract that has already ended is renewed from today, not backdated (30 Nov 2026). */
  today: string | null = null,
): RenewalDraft {
  const offered = new Set(offeredServiceIds);
  const term = Math.max(1, termMonthsBetween(source.startDate, source.endDate) ?? 12);
  /* The day after the old contract ends: both ends of a period are
     covered, so starting on the end date would overlap by a day. The new
     period runs the same number of months and ends the day before the same
     date (DEV-372, as activation counts it: 1 Dec 2027 to 30 Nov 2028). */
  const dayAfter = shiftDays(source.endDate, 1);
  const startDate = today && today > dayAfter ? today : dayAfter;
  const endDate = defaultEndDate(startDate, term) ?? "";

  /*
    29 Nov 2026 (Sami, AMC-2026-0007): a free line (the 24/7 hotline) came
    in without its Free tick and the draft could not be submitted; and the
    wizard repriced every line on today's rate card, so last year plus 5%
    (5,312.94) became 5,059.80. Free lines stay free; priced lines keep last
    year's price with the escalation, marked as a rate set on the proposal.
  */
  const reason = escalationPercent ? `Renewal: last year's price plus ${escalationPercent}%` : "Renewal: last year's price";
  const services = source.entitlements
    .filter((e) => offered.has(e.serviceId))
    .map((e) => {
      const free = e.basePrice === null && Number(e.contractedPrice ?? 0) === 0;
      return {
        serviceId: e.serviceId,
        included: true,
        units: e.units,
        frequency: e.frequency,
        free,
        basePrice: free || e.basePrice === null ? null : Math.round(e.basePrice * (1 + escalationPercent / 100) * 100) / 100,
        ...(free || e.basePrice === null ? {} : { rateOverride: true, rateOverrideReason: reason }),
      };
    });
  const droppedServiceIds = source.entitlements
    .filter((e) => !offered.has(e.serviceId))
    .map((e) => e.serviceId);

  const managers = [...source.accountManagers].slice(0, 2).map((m) => ({
    name: String(m?.name ?? ""),
    phone: String(m?.phone ?? ""),
  }));
  while (managers.length < 2) managers.push({ name: "", phone: "" });

  return {
    property: { ...source.property },
    customer: {
      ...source.customer,
      startDate,
      endDate,
      /* A new proposal gets its own number from the database. */
      proposalNumber: "",
    },
    accountManagers: managers,
    services,
    discountPercent: source.discountPercent,
    droppedServiceIds,
  };
}

/**
 * Why a renewal proposal cannot be started, or null when it can. One
 * renewal proposal per contract (the database enforces it too).
 */
/*
  A renewal proposal the client rejected no longer blocks a new one (30 Nov
  2026, the user: AMC-C-2026-0004's rejected AMC-2026-0007 kept "Start
  renewal" refused). It stays in AMC proposals, and is unlinked from the
  contract when the new one is started.
*/
export const CLOSED_RENEWAL_PROPOSAL_STATUSES: readonly string[] = ["proposal_rejected"];

/** True while a renewal proposal is still live (it blocks starting another). */
export function renewalProposalBlocks(status: string | null | undefined): boolean {
  return Boolean(status) && !CLOSED_RENEWAL_PROPOSAL_STATUSES.includes(String(status));
}

export function renewalBlockedReason(contract: {
  status: import("./contract-lifecycle").ContractStatus;
  renewedByContractId: string | null;
  hasRenewalProposal: boolean;
}): string | null {
  if (contract.status === "cancelled") return "A cancelled contract cannot be renewed.";
  if (contract.renewedByContractId) return "This contract has already been renewed.";
  if (contract.hasRenewalProposal) return "A renewal proposal already exists for this contract.";
  return null;
}

/* ------------------------------------------------------------------ */
/* Renewal reminders                                                   */
/* ------------------------------------------------------------------ */

/**
 * Days before the end date to remind the team: configuration DEFAULTS,
 * not an approved business schedule (BUSINESS DECISION REQUIRED).
 */
export const AMC_RENEWAL_REMINDER_DAYS: ReadonlyArray<number> = [60, 30, 15];

/**
 * Master switch. Off: reminders are only previewed, never created, so no
 * production reminder email can be sent by accident. Turn on (with the
 * approved thresholds) when the schedule is agreed.
 */
export const AMC_RENEWAL_REMINDERS_ENABLED = false;

/**
 * The reminder dates still ahead for a contract ending on `endDate`,
 * earliest first. The reminders themselves would be Todos (the existing
 * reminders cron emails them); see the implementation report.
 */
/** The planned reminders not already created for this contract. */
export function newReminders(
  planned: ReadonlyArray<{ daysBefore: number; remindOn: string }>,
  existingThresholds: ReadonlyArray<number>,
): Array<{ daysBefore: number; remindOn: string }> {
  const existing = new Set(existingThresholds);
  return planned.filter((reminder) => !existing.has(reminder.daysBefore));
}

export function planRenewalReminders(
  endDate: string,
  today: string,
  thresholds: ReadonlyArray<number> = AMC_RENEWAL_REMINDER_DAYS,
): Array<{ daysBefore: number; remindOn: string }> {
  return [...new Set(thresholds)]
    .filter((days) => Number.isInteger(days) && days > 0)
    .map((daysBefore) => {
      const end = new Date(`${endDate}T00:00:00Z`);
      end.setUTCDate(end.getUTCDate() - daysBefore);
      return { daysBefore, remindOn: end.toISOString().slice(0, 10) };
    })
    .filter((reminder) => reminder.remindOn >= today)
    .sort((a, b) => a.remindOn.localeCompare(b.remindOn));
}
