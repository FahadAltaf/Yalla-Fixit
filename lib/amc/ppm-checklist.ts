import { z } from "zod";

/*
  PPM checklists (2 Dec 2026, the user, item 13): "one tick per item with a
  photo as proof, editable per contract by the coordinator, and a PPM report
  for the client". Behrouz sends the lists; this is the structure.

  - AMC configuration keeps a standard list per service (the template).
  - A contract gets its own copy of a service's list the first time it is
    read; the coordinator then edits that copy. Removing an item switches
    it off, so the service is never copied again over the coordinator's
    choices.
  - A planned visit's job sheet carries every active item of its services,
    one per visit line. Each needs a result (the tick: OK, needs attention,
    fault, or not applicable) and, when the item asks for it, a photo.
  - The service report lists the items by service with their proof photos.

  Pure rules here; lib/server/amc/ppm-checklists.ts reads and writes them.
*/

export interface ChecklistItem {
  id: string;
  serviceId: string;
  label: string;
  category: string | null;
  photoRequired: boolean;
  sortOrder: number;
  active: boolean;
}

/** A visit line, as far as the checklist needs it. */
export interface ChecklistLine {
  id: string;
  serviceId: string;
  serviceLabel: string;
}

/** A check on the job sheet, as saved or as the phone sends it. */
export interface SheetCheck {
  contractItemId?: string | null;
  lineId: string | null;
  label: string;
  result: string | null;
}

export const CHECK_RESULTS = ["ok", "attention", "fault", "not_applicable"] as const;

const sameText = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const byOrder = (a: ChecklistItem, b: ChecklistItem) => a.sortOrder - b.sortOrder || a.label.localeCompare(b.label);

/** The services a contract still needs copied from the templates: those with no item at all (a switched-off item counts). */
export function servicesToCopy(serviceIds: readonly string[], contractItems: readonly Pick<ChecklistItem, "serviceId">[]): string[] {
  const have = new Set(contractItems.map((i) => i.serviceId));
  return [...new Set(serviceIds)].filter((id) => !have.has(id));
}

/** The items a visit line must answer: its service's active items, in order. */
export function lineItems(line: Pick<ChecklistLine, "serviceId">, items: readonly ChecklistItem[]): ChecklistItem[] {
  return items.filter((i) => i.active && i.serviceId === line.serviceId).sort(byOrder);
}

/**
 * The contract item a check answers: the one it names, else (a phone that
 * does not send the id yet) the item of its line's service with the same
 * wording. Null for a check the technician added themselves.
 */
export function matchItem(check: Pick<SheetCheck, "contractItemId" | "lineId" | "label">, lines: readonly ChecklistLine[], items: readonly ChecklistItem[]): ChecklistItem | null {
  const line = lines.find((l) => l.id === check.lineId);
  if (check.contractItemId) {
    const named = items.find((i) => i.id === check.contractItemId);
    if (named && (!line || line.serviceId === named.serviceId)) return named;
  }
  if (!line) return null;
  return items.find((i) => i.serviceId === line.serviceId && sameText(i.label, check.label)) ?? null;
}

/** One check the sheet must show: answered or still open. */
export interface VisitCheck {
  contractItemId: string | null;
  lineId: string | null;
  label: string;
  category: string | null;
  photoRequired: boolean;
  result: string | null;
  note: string | null;
}

/**
 * The visit's checklist: what was saved, in its order, then every contract
 * item not answered yet (unanswered, never assumed OK), line by line. The
 * category of an item from the contract defaults to its service.
 */
export function visitChecklist(
  lines: readonly ChecklistLine[],
  items: readonly ChecklistItem[],
  saved: readonly (SheetCheck & { assetId?: string | null; category?: string | null; note?: string | null; photoRequired?: boolean })[],
): VisitCheck[] {
  const answered = new Set<string>();
  const out: VisitCheck[] = saved.map((c) => {
    const item = matchItem(c, lines, items);
    if (item) answered.add(`${c.lineId}:${item.id}`);
    return {
      contractItemId: item?.id ?? null,
      lineId: c.lineId,
      label: c.label,
      category: c.category ?? item?.category ?? null,
      photoRequired: item ? item.photoRequired : Boolean(c.photoRequired),
      result: c.result,
      note: c.note ?? null,
    };
  });
  for (const line of lines) {
    for (const item of lineItems(line, items)) {
      if (answered.has(`${line.id}:${item.id}`)) continue;
      out.push({ contractItemId: item.id, lineId: line.id, label: item.label, category: item.category ?? line.serviceLabel, photoRequired: item.photoRequired, result: null, note: null });
    }
  }
  return out;
}

/** A photo, as far as proof needs it. */
export interface ProofPhoto {
  contractItemId: string | null;
  lineId: string | null;
}

/** Whether a photo proves this check: taken for its item, on its line (or no line given). */
export const proves = (photo: ProofPhoto, check: { contractItemId: string | null; lineId: string | null }) =>
  Boolean(check.contractItemId) && photo.contractItemId === check.contractItemId && (!photo.lineId || !check.lineId || photo.lineId === check.lineId);

/**
 * What stops the sheet being submitted, for the contract's checklist: an
 * item with no result, and an item that asks for a photo with none. "Not
 * applicable" needs no photo. A trade not completed at all is not asked
 * for its checklist.
 */
export function checklistProblems(input: {
  lines: readonly (ChecklistLine & { outcome: string | null })[];
  items: readonly ChecklistItem[];
  checks: readonly SheetCheck[];
  photos: readonly ProofPhoto[];
}): string[] {
  const out: string[] = [];
  const open: string[] = [];
  const noPhoto: string[] = [];
  for (const line of input.lines) {
    if (line.outcome === "not_completed") continue;
    for (const item of lineItems(line, input.items)) {
      const check = input.checks.find((c) => c.lineId === line.id && matchItem(c, input.lines, input.items)?.id === item.id);
      if (!check?.result) {
        open.push(item.label);
        continue;
      }
      if (item.photoRequired && check.result !== "not_applicable" && !input.photos.some((p) => proves(p, { contractItemId: item.id, lineId: line.id }))) noPhoto.push(item.label);
    }
  }
  const list = (labels: string[]) => (labels.length > 3 ? `${labels.slice(0, 3).join(", ")} and ${labels.length - 3} more` : labels.join(", "));
  if (open.length) out.push(`Tick every checklist item (${open.length} left: ${list(open)})`);
  if (noPhoto.length) out.push(`Add a photo for every checklist item that needs one (${list(noPhoto)})`);
  return out;
}

/**
 * Behrouz's lists, pasted: one item per line; "Category | Item" (or a tab)
 * sets the category; bullets, numbers and blank lines are dropped.
 */
export function parseChecklistPaste(text: string): Array<{ label: string; category: string | null }> {
  const out: Array<{ label: string; category: string | null }> = [];
  const bullet = (s: string) => s.replace(/^\s*(?:[-*•▪◦]|\d+[.)]|[a-z][.)])\s+/i, "").trim();
  for (const raw of text.split(/\r?\n/)) {
    const line = bullet(raw);
    if (!line) continue;
    const parts = line.split(/\s*\|\s*|\t+/).map((p) => p.trim()).filter(Boolean);
    /* The number may follow the group too ("Strainer | 1. Open it"): it kept "1." (3 Dec 2026). */
    const [category, label] = parts.length >= 2 ? [parts[0], bullet(parts.slice(1).join(" "))] : [null, parts[0]];
    if (!label) continue;
    out.push({ label: label.slice(0, 300), category: category ? category.slice(0, 100) : null });
  }
  return out.slice(0, 200);
}

/* ------------------------------------------------------------------ */
/* What the routes accept                                              */
/* ------------------------------------------------------------------ */

const uuid = z.string().uuid();
const label = z.string().trim().min(1, "Name the item").max(300);
const category = z
  .string()
  .trim()
  .max(100)
  .optional()
  .nullable()
  .transform((v) => (v ? v : null));
const serviceId = z.string().trim().min(1).max(80);

/** One change to a list (the templates or a contract's own). */
export const checklistActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("add"), serviceId, label, category, photoRequired: z.boolean().default(true) }).strict(),
  z.object({ action: z.literal("update"), id: uuid, label, category, photoRequired: z.boolean() }).strict(),
  z.object({ action: z.literal("remove"), id: uuid }).strict(),
  z.object({ action: z.literal("restore"), id: uuid }).strict(),
  z.object({ action: z.literal("move"), id: uuid, direction: z.enum(["up", "down"]) }).strict(),
  z
    .object({
      action: z.literal("import"),
      serviceId,
      items: z.array(z.object({ label, category }).strict()).min(1, "Paste at least one item").max(200),
      photoRequired: z.boolean().default(true),
    })
    .strict(),
  /* A contract only: its list for a service made again from the current template. */
  z.object({ action: z.literal("reset"), serviceId }).strict(),
]);
export type ChecklistAction = z.infer<typeof checklistActionSchema>;

/*
  A contract's Checklists tab shows one list for all its services (4 Dec
  2026, the user): an item is still kept per service, because each visit's
  job sheet takes the items of its own services, but the same item on
  several services is one row, tagged with them ("All services" when it is
  on every one).
*/

/** One row of the contract's list: the same item (wording and group) on one or more services. */
export interface ChecklistRow {
  key: string;
  label: string;
  category: string | null;
  photoRequired: boolean;
  items: ChecklistItem[];
  serviceIds: string[];
  /** On every service of the contract. */
  allServices: boolean;
}

const rowKey = (i: Pick<ChecklistItem, "label" | "category">) => `${i.label.trim().toLowerCase()}|${(i.category ?? "").trim().toLowerCase()}`;

/** The rows of a contract's list, from its items (active or removed ones, as given), in the services' order. */
export function checklistRows(serviceIds: readonly string[], items: readonly ChecklistItem[]): ChecklistRow[] {
  const rank = (id: string) => (serviceIds.indexOf(id) < 0 ? serviceIds.length : serviceIds.indexOf(id));
  const sorted = [...items].sort((a, b) => rank(a.serviceId) - rank(b.serviceId) || byOrder(a, b));
  const rows = new Map<string, ChecklistRow>();
  for (const item of sorted) {
    const key = rowKey(item);
    const row = rows.get(key) ?? { key, label: item.label, category: item.category, photoRequired: false, items: [], serviceIds: [], allServices: false };
    row.items.push(item);
    if (!row.serviceIds.includes(item.serviceId)) row.serviceIds.push(item.serviceId);
    row.photoRequired ||= item.photoRequired;
    rows.set(key, row);
  }
  const all = new Set(serviceIds);
  return [...rows.values()].map((r) => ({ ...r, allServices: all.size > 0 && [...all].every((id) => r.serviceIds.includes(id)) }));
}

/**
 * The changes that save a row: its items on the services kept are updated,
 * those on services taken off are removed, and services added get the item.
 * A new row (no items yet) is one add per service.
 */
export function rowSaveActions(
  row: Pick<ChecklistRow, "items"> | null,
  serviceIds: readonly string[],
  value: { label: string; category: string | null; photoRequired: boolean },
): ChecklistAction[] {
  const items = row?.items ?? [];
  const target = new Set(serviceIds);
  const actions: ChecklistAction[] = [];
  for (const item of items) {
    actions.push(target.has(item.serviceId) ? { action: "update", id: item.id, ...value } : { action: "remove", id: item.id });
  }
  for (const id of serviceIds) {
    if (!items.some((i) => i.serviceId === id)) actions.push({ action: "add", serviceId: id, ...value });
  }
  return actions;
}

/** The new order after moving one item up or down among its service's items. */
export function movedOrder(items: readonly ChecklistItem[], id: string, direction: "up" | "down"): Array<{ id: string; sortOrder: number }> {
  const item = items.find((i) => i.id === id);
  if (!item) return [];
  const list = items.filter((i) => i.serviceId === item.serviceId && i.active).sort(byOrder);
  const at = list.findIndex((i) => i.id === id);
  const to = direction === "up" ? at - 1 : at + 1;
  if (at < 0 || to < 0 || to >= list.length) return [];
  [list[at], list[to]] = [list[to], list[at]];
  return list.map((i, index) => ({ id: i.id, sortOrder: index })).filter((x) => items.find((i) => i.id === x.id)?.sortOrder !== x.sortOrder);
}
