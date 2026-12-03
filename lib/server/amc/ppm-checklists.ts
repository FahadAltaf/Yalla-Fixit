import type { SupabaseClient } from "@supabase/supabase-js";

import {
  movedOrder,
  servicesToCopy,
  type ChecklistAction,
  type ChecklistItem,
} from "@/lib/amc/ppm-checklist";
import { recordAmcAudit } from "@/lib/server/amc/audit";
import { ContractError } from "@/lib/server/amc/contracts";
import { readAmcSettings } from "@/lib/server/amc/settings";

/*
  PPM checklists (2 Dec 2026; rules in lib/amc/ppm-checklist.ts): the
  templates per service, each contract's own copy, and the copy made the
  first time a contract's list for a service is read (the contract's
  Checklists tab, or a visit's job sheet). Before migration 20261203100000
  every read answers "not set up" and job sheets work as before.
*/

type Admin = SupabaseClient;
type Row = Record<string, unknown>;
type Actor = { id: string | null; label: string | null };

const TEMPLATES = "amc_ppm_checklist_templates";
const CONTRACT_ITEMS = "amc_contract_checklist_items";
const COLUMNS = "id, service_id, label, category, photo_required, sort_order, active";

export const CHECKLISTS_NOT_SET_UP = "PPM checklists need the AMC database update 20261203100000.";

const missingTable = (e: { code?: string; message?: string } | null) =>
  Boolean(e) && (e!.code === "42P01" || e!.code === "PGRST205" || e!.code === "42703" || /amc_ppm_checklist|amc_contract_checklist|contract_item_id/.test(e!.message ?? ""));

const toItem = (r: Row): ChecklistItem => ({
  id: String(r.id),
  serviceId: String(r.service_id),
  label: String(r.label),
  category: typeof r.category === "string" && r.category.trim() ? r.category : null,
  photoRequired: r.photo_required !== false,
  sortOrder: Number(r.sort_order ?? 0),
  active: r.active !== false,
});

function fail(error: { code?: string; message: string }): ContractError {
  if (missingTable(error)) return new ContractError(CHECKLISTS_NOT_SET_UP, 503);
  return new ContractError(error.message, 500);
}

/*
  The services a checklist can be kept for: every one that gets planned
  visits. "fixed" (a set number a year, such as Y-strainer or coil cleaning)
  is planned like "ppm" (schedulableLines in ppm.ts); it was left out, so
  those visits could never have a checklist (3 Dec 2026).
*/
const CHECKLIST_FREQUENCIES = new Set(["ppm", "fixed", "weekly"]);

export async function checklistServices(admin: Admin): Promise<Array<{ id: string; label: string; enabled: boolean }>> {
  const settings = await readAmcSettings(admin);
  return settings.services
    .filter((s) => CHECKLIST_FREQUENCIES.has(s.frequencyType))
    .map((s) => ({ id: s.id, label: s.label, enabled: s.enabled !== false }));
}

/* ------------------------------------------------------------------ */
/* Reading                                                             */
/* ------------------------------------------------------------------ */

export async function readTemplates(admin: Admin): Promise<{ migrated: boolean; items: ChecklistItem[] }> {
  const { data, error } = await admin.from(TEMPLATES).select(COLUMNS).order("service_id").order("sort_order");
  if (error) {
    if (missingTable(error)) return { migrated: false, items: [] };
    throw fail(error);
  }
  return { migrated: true, items: ((data ?? []) as Row[]).map(toItem) };
}

async function readContractItems(admin: Admin, contractId: string): Promise<ChecklistItem[]> {
  const { data, error } = await admin.from(CONTRACT_ITEMS).select(COLUMNS).eq("contract_id", contractId).order("service_id").order("sort_order");
  if (error) throw fail(error);
  return ((data ?? []) as Row[]).map(toItem);
}

/**
 * The contract's items, with every listed service that has none yet copied
 * from its template first. A service with no template yet stays empty and
 * is copied once its template exists.
 */
export async function contractItems(admin: Admin, contractId: string, serviceIds: readonly string[], actor: Actor | null = null): Promise<ChecklistItem[]> {
  const items = await readContractItems(admin, contractId);
  const copy = servicesToCopy(serviceIds, items);
  if (!copy.length) return items;
  const { data: templates, error } = await admin.from(TEMPLATES).select(COLUMNS).in("service_id", copy).eq("active", true).order("sort_order");
  if (error) throw fail(error);
  const rows = ((templates ?? []) as Row[]).map((t, i) => ({
    contract_id: contractId,
    service_id: String(t.service_id),
    label: String(t.label),
    category: t.category ?? null,
    photo_required: t.photo_required !== false,
    sort_order: Number(t.sort_order ?? i),
    template_item_id: String(t.id),
    created_by: actor?.id ?? null,
  }));
  if (!rows.length) return items;
  const { error: insertError } = await admin.from(CONTRACT_ITEMS).insert(rows);
  /* 23505: another read copied them a moment ago; read what it made. */
  if (insertError && insertError.code !== "23505") throw fail(insertError);
  return readContractItems(admin, contractId);
}

/** The services on a contract with planned visits: its visit allowances. */
async function contractServiceIds(admin: Admin, contractId: string): Promise<string[]> {
  const { data, error } = await admin.from("amc_contract_entitlements").select("service_id, entitlement_type").eq("contract_id", contractId);
  if (error) throw new ContractError(error.message, 500);
  const allowed = new Set((await checklistServices(admin)).map((s) => s.id));
  return [...new Set(((data ?? []) as Row[]).filter((e) => e.entitlement_type === "visits" && allowed.has(String(e.service_id))).map((e) => String(e.service_id)))];
}

export interface ContractChecklistView {
  migrated: boolean;
  services: Array<{ id: string; label: string; items: ChecklistItem[]; hasTemplate: boolean }>;
}

/** The contract's Checklists tab: each of its PPM services with its items (switched-off ones too, to restore). */
export async function contractChecklistView(admin: Admin, contractId: string, actor: Actor | null): Promise<ContractChecklistView> {
  const templates = await readTemplates(admin);
  if (!templates.migrated) return { migrated: false, services: [] };
  const [serviceIds, catalogue] = await Promise.all([contractServiceIds(admin, contractId), checklistServices(admin)]);
  const items = await contractItems(admin, contractId, serviceIds, actor);
  /* A service whose items were kept although the contract no longer has its visits still shows. */
  const ids = [...new Set([...serviceIds, ...items.map((i) => i.serviceId)])];
  return {
    migrated: true,
    services: ids.map((id) => ({
      id,
      label: catalogue.find((s) => s.id === id)?.label ?? id,
      items: items.filter((i) => i.serviceId === id),
      hasTemplate: templates.items.some((t) => t.serviceId === id && t.active),
    })),
  };
}

/* ------------------------------------------------------------------ */
/* Changing a list                                                     */
/* ------------------------------------------------------------------ */

type Scope = { table: typeof TEMPLATES } | { table: typeof CONTRACT_ITEMS; contractId: string };

async function scopeItems(admin: Admin, scope: Scope): Promise<ChecklistItem[]> {
  if (scope.table === TEMPLATES) {
    const r = await readTemplates(admin);
    if (!r.migrated) throw new ContractError(CHECKLISTS_NOT_SET_UP, 503);
    return r.items;
  }
  return readContractItems(admin, scope.contractId);
}

function scoped<T extends { eq: (column: string, value: string) => T }>(query: T, scope: Scope): T {
  return scope.table === CONTRACT_ITEMS ? query.eq("contract_id", scope.contractId) : query;
}

/** One change to the templates or to a contract's list. Returns a short description for the audit. */
async function applyAction(admin: Admin, scope: Scope, action: ChecklistAction, actor: Actor): Promise<string> {
  const now = new Date().toISOString();
  const items = await scopeItems(admin, scope);
  const owned = (id: string) => {
    const item = items.find((i) => i.id === id);
    if (!item) throw new ContractError("That checklist item is not on this list.", 404);
    return item;
  };
  const extra = scope.table === CONTRACT_ITEMS ? { contract_id: scope.contractId } : {};
  const nextOrder = (serviceId: string) => Math.max(-1, ...items.filter((i) => i.serviceId === serviceId).map((i) => i.sortOrder)) + 1;

  switch (action.action) {
    case "add": {
      const { error } = await admin.from(scope.table).insert({
        ...extra,
        service_id: action.serviceId,
        label: action.label,
        category: action.category,
        photo_required: action.photoRequired,
        sort_order: nextOrder(action.serviceId),
        created_by: actor.id,
        updated_by: actor.id,
      });
      if (error) throw fail(error);
      return `Added "${action.label}"`;
    }
    case "import": {
      const start = nextOrder(action.serviceId);
      const { error } = await admin.from(scope.table).insert(
        action.items.map((i, index) => ({
          ...extra,
          service_id: action.serviceId,
          label: i.label,
          category: i.category,
          photo_required: action.photoRequired,
          sort_order: start + index,
          created_by: actor.id,
          updated_by: actor.id,
        })),
      );
      if (error) throw fail(error);
      return `Added ${action.items.length} item${action.items.length === 1 ? "" : "s"}`;
    }
    case "update": {
      const before = owned(action.id);
      const { error } = await scoped(admin.from(scope.table).update({ label: action.label, category: action.category, photo_required: action.photoRequired, updated_by: actor.id, updated_at: now }).eq("id", action.id), scope);
      if (error) throw fail(error);
      return before.label === action.label ? `Changed "${action.label}"` : `Renamed "${before.label}" to "${action.label}"`;
    }
    case "remove":
    case "restore": {
      const item = owned(action.id);
      const { error } = await scoped(
        admin
          .from(scope.table)
          .update({ active: action.action === "restore", updated_by: actor.id, updated_at: now, ...(action.action === "restore" ? { sort_order: nextOrder(item.serviceId) } : {}) })
          .eq("id", action.id),
        scope,
      );
      if (error) throw fail(error);
      return `${action.action === "remove" ? "Removed" : "Restored"} "${item.label}"`;
    }
    case "move": {
      const item = owned(action.id);
      for (const change of movedOrder(items, action.id, action.direction)) {
        const { error } = await scoped(admin.from(scope.table).update({ sort_order: change.sortOrder, updated_at: now }).eq("id", change.id), scope);
        if (error) throw fail(error);
      }
      return `Moved "${item.label}" ${action.direction}`;
    }
    case "reset": {
      if (scope.table !== CONTRACT_ITEMS) throw new ContractError("Only a contract's list is made again from the template.", 400);
      const { data: templates, error } = await admin.from(TEMPLATES).select(COLUMNS).eq("service_id", action.serviceId).eq("active", true).order("sort_order");
      if (error) throw fail(error);
      const fresh = ((templates ?? []) as Row[]).map(toItem);
      if (!fresh.length) throw new ContractError("This service has no standard checklist yet.", 409);
      const { data: copies, error: copiesError } = await admin.from(CONTRACT_ITEMS).select("id, template_item_id").eq("contract_id", scope.contractId).eq("service_id", action.serviceId);
      if (copiesError) throw fail(copiesError);
      const byTemplate = new Map(((copies ?? []) as Row[]).filter((c) => c.template_item_id).map((c) => [String(c.template_item_id), String(c.id)]));
      /* Everything the template does not hold is switched off; the template's items come back as they are there. */
      const { error: offError } = await admin.from(CONTRACT_ITEMS).update({ active: false, updated_by: actor.id, updated_at: now }).eq("contract_id", scope.contractId).eq("service_id", action.serviceId);
      if (offError) throw fail(offError);
      for (const [index, t] of fresh.entries()) {
        const values = { label: t.label, category: t.category, photo_required: t.photoRequired, sort_order: index, active: true, updated_by: actor.id, updated_at: now };
        const existing = byTemplate.get(t.id);
        const { error: putError } = existing
          ? await admin.from(CONTRACT_ITEMS).update(values).eq("id", existing)
          : await admin.from(CONTRACT_ITEMS).insert({ ...values, contract_id: scope.contractId, service_id: action.serviceId, template_item_id: t.id, created_by: actor.id });
        if (putError) throw fail(putError);
      }
      return `Made the list again from the standard checklist (${fresh.length} items)`;
    }
  }
}

export async function changeTemplate(admin: Admin, action: ChecklistAction, actor: Actor) {
  if (action.action === "reset") throw new ContractError("The standard checklist has nothing to reset from.", 400);
  const what = await applyAction(admin, { table: TEMPLATES }, action, actor);
  const serviceId = "serviceId" in action ? action.serviceId : null;
  await recordAmcAudit(admin, { entityType: "config", entityId: null, eventType: "ppm_checklist_template_changed", actorId: actor.id, actorLabel: actor.label, payload: { what, serviceId } });
  return readTemplates(admin);
}

export async function changeContractChecklist(admin: Admin, contractId: string, action: ChecklistAction, actor: Actor) {
  if (action.action === "add" || action.action === "import") {
    const allowed = new Set((await checklistServices(admin)).map((s) => s.id));
    if (!allowed.has(action.serviceId)) throw new ContractError("That service has no planned visits.", 400);
  }
  const what = await applyAction(admin, { table: CONTRACT_ITEMS, contractId }, action, actor);
  await recordAmcAudit(admin, { entityType: "contract", entityId: contractId, eventType: "ppm_checklist_changed", actorId: actor.id, actorLabel: actor.label, payload: { what } });
  return contractChecklistView(admin, contractId, actor);
}

/* ------------------------------------------------------------------ */
/* For a visit's job sheet                                             */
/* ------------------------------------------------------------------ */

/**
 * The contract items a visit's lines answer, copied from the templates
 * first where needed. Empty (never an error) before the migration, so a job
 * sheet always opens.
 */
export async function visitChecklistItems(admin: Admin, contractId: string, serviceIds: readonly string[]): Promise<ChecklistItem[]> {
  if (!serviceIds.length) return [];
  try {
    return await contractItems(admin, contractId, serviceIds);
  } catch (error) {
    if (error instanceof ContractError && error.status === 503) return [];
    throw error;
  }
}
