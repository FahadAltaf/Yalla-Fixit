"use client";

import { useState, type ReactNode } from "react";
import { Camera, ClipboardList, ClipboardPaste, ListChecks, Pencil, Plus, Trash2, Undo2 } from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { SectionCard } from "@/components/shared/kaizen";
import { ErrorState, ListSkeleton, SectionSkeleton, SubmitButton, useConfirm } from "@/components/shared/kaizen-states";
import { amcRequest } from "@/lib/amc/http-cache";
import { checklistRows, parseChecklistPaste, rowSaveActions, type ChecklistAction, type ChecklistItem, type ChecklistRow } from "@/lib/amc/ppm-checklist";

import { Field, PanelEmpty, SectionDialog } from "./call-out-shared";
import { useAmcData } from "./use-amc-data";

/*
  PPM checklists (2 Dec 2026, item 13): the standard list per service in
  AMC configuration, and each contract's own copy on its Checklists tab.
  The technician ticks every item on the phone, with a photo where the item
  asks for one; the service report lists them with their photos.

  4 Dec 2026 (the user): the contract shows one list for all its services,
  each item tagged with its service ("All services" when on every one); no
  paste and no reordering there.
*/

type ServiceList = { id: string; label: string; items: ChecklistItem[]; hasTemplate?: boolean };
type ItemValue = { label: string; category: string | null; photoRequired: boolean };

const ALL = "__all__";
const KEEP = "__keep__";

/** The small "Photo" mark on an item that needs a photo as proof. */
function PhotoBadge() {
  return (
    <Badge variant="outline" className="text-muted-foreground h-6 shrink-0 gap-1 rounded-md px-2 text-xs font-normal">
      <Camera className="size-3.5" aria-hidden />
      Photo
    </Badge>
  );
}

/** A service tag on a row of the contract's list. */
function ServiceTag({ children }: { children: ReactNode }) {
  return (
    <Badge variant="secondary" className="h-6 shrink-0 rounded-md px-2 text-xs font-normal">
      {children}
    </Badge>
  );
}

/** The fields every checklist item has: what to check, its group and whether it needs a photo. */
function ItemFields({
  label,
  setLabel,
  category,
  setCategory,
  photoRequired,
  setPhotoRequired,
}: {
  label: string;
  setLabel: (v: string) => void;
  category: string;
  setCategory: (v: string) => void;
  photoRequired: boolean;
  setPhotoRequired: (v: boolean) => void;
}) {
  return (
    <>
      <Field id="checklist-label" label="Item">
        <Input id="checklist-label" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={300} placeholder="Clean the indoor unit filters" autoFocus />
      </Field>
      <Field id="checklist-category" label="Group (optional)" hint="Items with the same group show together, such as Indoor unit or Outdoor unit.">
        <Input id="checklist-category" value={category} onChange={(e) => setCategory(e.target.value)} maxLength={100} />
      </Field>
      <div className="flex items-start justify-between gap-4 rounded-lg border px-4 py-3">
        <div>
          <Label htmlFor="checklist-photo">Photo as proof</Label>
          <p className="text-muted-foreground mt-0.5 text-xs">The job sheet cannot be submitted until this item has a photo (unless marked not applicable).</p>
        </div>
        <Switch id="checklist-photo" checked={photoRequired} onCheckedChange={setPhotoRequired} />
      </div>
    </>
  );
}

/* ------------------------------------------------------------------ */
/* AMC configuration: one service's standard list                      */
/* ------------------------------------------------------------------ */

/** One service's standard list: its items in order, with add / paste in the header and edit, remove per row. */
function ChecklistServiceCard({ service, canEdit, onAction }: { service: ServiceList; canEdit: boolean; onAction: (action: ChecklistAction) => Promise<boolean> }) {
  const active = service.items.filter((i) => i.active).sort((a, b) => a.sortOrder - b.sortOrder);
  const removed = service.items.filter((i) => !i.active);
  const [editing, setEditing] = useState<ChecklistItem | "new" | null>(null);
  const [pasting, setPasting] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const { confirm, dialog } = useConfirm();
  const withPhoto = active.filter((i) => i.photoRequired).length;

  const run = async (id: string, action: ChecklistAction) => {
    setBusyId(id);
    await onAction(action);
    setBusyId(null);
  };
  const remove = async (item: ChecklistItem) => {
    const ok = await confirm({
      title: `Remove "${item.label}"?`,
      description: "Contracts copied from now on leave it out; contracts already copied keep their own list. You can restore it.",
      confirmText: "Remove",
      variant: "destructive",
    });
    if (ok) await run(item.id, { action: "remove", id: item.id });
  };

  const actions = canEdit ? (
    <div className="flex flex-wrap items-center gap-2">
      <Button variant="outline" size="sm" onClick={() => setPasting(true)}>
        <ClipboardPaste className="size-4" />
        <span className="hidden sm:inline">Paste a list</span>
      </Button>
      <Button size="sm" onClick={() => setEditing("new")}>
        <Plus className="size-4" />
        Add item
      </Button>
    </div>
  ) : null;

  return (
    <SectionCard
      icon={<ListChecks />}
      title={service.label}
      description={active.length ? `${active.length} item${active.length === 1 ? "" : "s"}, ${withPhoto} with a photo as proof` : undefined}
      action={actions}
      bodyClassName={active.length ? "border-t" : "px-5 pb-5"}
    >
      {active.length === 0 ? (
        <PanelEmpty icon={<ClipboardList />} title="No checklist yet" description={'Add items one by one, or paste the list: one item per line, "Category | Item" to group them.'} />
      ) : (
        <ol className="divide-y">
          {active.map((item, index) => (
            <li key={item.id} className="flex items-center gap-3 px-5 py-3">
              <span className="text-muted-foreground w-6 shrink-0 text-right text-sm tabular-nums">{index + 1}.</span>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium">{item.label}</p>
                {item.category ? <p className="text-muted-foreground text-xs">{item.category}</p> : null}
              </div>
              {item.photoRequired ? <PhotoBadge /> : null}
              {canEdit ? (
                <div className="flex shrink-0 items-center">
                  <Button variant="ghost" size="icon" className="size-8" aria-label={`Edit ${item.label}`} onClick={() => setEditing(item)}>
                    <Pencil className="size-4" />
                  </Button>
                  <Button variant="ghost" size="icon" className="size-8" aria-label={`Remove ${item.label}`} disabled={busyId !== null} onClick={() => void remove(item)}>
                    <Trash2 className="size-4" />
                  </Button>
                </div>
              ) : null}
            </li>
          ))}
        </ol>
      )}
      {removed.length && canEdit ? (
        <RemovedList
          className={active.length ? "border-t px-5 py-3" : "pt-3"}
          rows={removed.map((i) => ({ key: i.id, label: i.label }))}
          disabled={busyId !== null}
          onRestore={(key) => void run(key, { action: "restore", id: key })}
        />
      ) : null}

      {editing ? (
        <TemplateItemDialog
          key={editing === "new" ? "new" : editing.id}
          item={editing === "new" ? null : editing}
          serviceLabel={service.label}
          onClose={() => setEditing(null)}
          onSave={(value) => onAction(editing === "new" ? { action: "add", serviceId: service.id, ...value } : { action: "update", id: editing.id, ...value })}
        />
      ) : null}
      {pasting ? <PasteDialog serviceLabel={service.label} onClose={() => setPasting(false)} onSave={(items, photoRequired) => onAction({ action: "import", serviceId: service.id, items, photoRequired })} /> : null}
      {dialog}
    </SectionCard>
  );
}

/** "Show removed items", with a Restore per item. */
function RemovedList({ className, rows, disabled, onRestore }: { className: string; rows: Array<{ key: string; label: string; tag?: string }>; disabled: boolean; onRestore: (key: string) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={className}>
      <Button variant="link" size="sm" className="h-auto px-0" onClick={() => setOpen((v) => !v)}>
        {open ? "Hide" : "Show"} removed items ({rows.length})
      </Button>
      {open ? (
        <ul className="mt-2 grid gap-1">
          {rows.map((r) => (
            <li key={r.key} className="flex items-center justify-between gap-3 text-sm">
              <span className="text-muted-foreground min-w-0 truncate">
                <span className="line-through">{r.label}</span>
                {r.tag ? <span className="ml-2 text-xs">{r.tag}</span> : null}
              </span>
              <Button variant="ghost" size="sm" disabled={disabled} onClick={() => onRestore(r.key)}>
                <Undo2 className="size-4" />
                Restore
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function TemplateItemDialog({ item, serviceLabel, onClose, onSave }: { item: ChecklistItem | null; serviceLabel: string; onClose: () => void; onSave: (value: ItemValue) => Promise<boolean> }) {
  const [label, setLabel] = useState(item?.label ?? "");
  const [category, setCategory] = useState(item?.category ?? "");
  const [photoRequired, setPhotoRequired] = useState(item?.photoRequired ?? true);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    const ok = await onSave({ label: label.trim(), category: category.trim() || null, photoRequired });
    setBusy(false);
    if (ok) onClose();
  };
  return (
    <SectionDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={item ? "Edit checklist item" : `Add to ${serviceLabel}`}
      description="What the technician checks and ticks on each visit."
      busy={busy}
      submit={
        <SubmitButton onClick={() => void save()} disabled={!label.trim()} pending={busy} pendingLabel="Saving…">
          {item ? "Save" : "Add item"}
        </SubmitButton>
      }
    >
      <ItemFields label={label} setLabel={setLabel} category={category} setCategory={setCategory} photoRequired={photoRequired} setPhotoRequired={setPhotoRequired} />
    </SectionDialog>
  );
}

function PasteDialog({
  serviceLabel,
  onClose,
  onSave,
}: {
  serviceLabel: string;
  onClose: () => void;
  onSave: (items: Array<{ label: string; category: string | null }>, photoRequired: boolean) => Promise<boolean>;
}) {
  const [text, setText] = useState("");
  const [photoRequired, setPhotoRequired] = useState(true);
  const [busy, setBusy] = useState(false);
  const items = parseChecklistPaste(text);
  const save = async () => {
    setBusy(true);
    const ok = await onSave(items, photoRequired);
    setBusy(false);
    if (ok) onClose();
  };
  return (
    <SectionDialog
      open
      wide
      onOpenChange={(open) => !open && onClose()}
      title={`Paste a list into ${serviceLabel}`}
      description='One item per line. Write "Group | Item" to group items. Bullets and numbers are dropped. The items go after the ones already there.'
      busy={busy}
      submit={
        <SubmitButton onClick={() => void save()} disabled={!items.length} pending={busy} pendingLabel="Adding…">
          {items.length ? `Add ${items.length} item${items.length === 1 ? "" : "s"}` : "Add items"}
        </SubmitButton>
      }
    >
      <Field id="checklist-paste" label="Items">
        <Textarea
          id="checklist-paste"
          rows={10}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={"Indoor unit | Clean the filters\nIndoor unit | Check the drain line\nOutdoor unit | Clean the condenser coil"}
          autoFocus
        />
      </Field>
      <div className="flex items-start justify-between gap-4 rounded-lg border px-4 py-3">
        <div>
          <Label htmlFor="checklist-paste-photo">Photo as proof for each</Label>
          <p className="text-muted-foreground mt-0.5 text-xs">Change it per item afterwards.</p>
        </div>
        <Switch id="checklist-paste-photo" checked={photoRequired} onCheckedChange={setPhotoRequired} />
      </div>
    </SectionDialog>
  );
}

/** Calls a list's change route and hands back its new state, with a toast either way. */
function useChecklistChange<T>(url: string, method: "PUT" | "POST", onChanged: (next: T) => void) {
  return async (action: ChecklistAction): Promise<boolean> => {
    try {
      onChanged(await amcRequest<T>(url, { method, body: JSON.stringify(action) }));
      toast.success(action.action === "remove" ? "Removed." : action.action === "restore" ? "Restored." : "Saved.");
      return true;
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not change the checklist.");
      return false;
    }
  };
}

function Loading() {
  return (
    <SectionSkeleton>
      <ListSkeleton rows={5} />
    </SectionSkeleton>
  );
}

const NOT_SET_UP = "PPM checklists arrive with the AMC database update 20261203100000.";

type TemplatesResponse = { migrated: boolean; items: ChecklistItem[]; services: Array<{ id: string; label: string; enabled: boolean }>; canEdit: boolean };

/** AMC configuration, PPM checklists: the standard list of each service with planned visits, one service at a time. */
export function PpmChecklistTemplates() {
  const { data, error, loading, reload } = useAmcData(() => amcRequest<TemplatesResponse>("/api/amc-config/ppm-checklists"), "ppm-checklist-templates");
  const [changed, setChanged] = useState<TemplatesResponse | null>(null);
  const [serviceId, setServiceId] = useState<string | null>(null);
  const change = useChecklistChange<TemplatesResponse>("/api/amc-config/ppm-checklists", "PUT", setChanged);

  if (error) return <ErrorState title="Could not load the PPM checklists" message={error} onRetry={reload} />;
  const current = changed ?? data;
  if (loading || !current) return <Loading />;
  if (!current.migrated) {
    return (
      <SectionCard icon={<ListChecks />} title="PPM checklists" bodyClassName="px-5 pb-5">
        <p className="text-muted-foreground text-sm">{NOT_SET_UP}</p>
      </SectionCard>
    );
  }
  const services = [...current.services].sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.label.localeCompare(b.label));
  const selected = services.find((s) => s.id === serviceId) ?? services[0];
  const count = (id: string) => current.items.filter((i) => i.serviceId === id && i.active).length;

  return (
    <div className="flex flex-col gap-4">
      <SectionCard
        icon={<ListChecks />}
        title="PPM checklists"
        description="The standard checklist of each service with planned visits. A contract copies a service's list the first time it is opened, and its coordinator can change that copy on the contract's Checklists tab."
        bodyClassName="border-t px-5 py-4"
      >
        <div className="grid max-w-sm gap-2">
          <Label htmlFor="ppm-checklist-service">Service</Label>
          <Select value={selected?.id ?? ""} onValueChange={setServiceId}>
            <SelectTrigger id="ppm-checklist-service" className="w-full">
              <SelectValue placeholder="Choose a service" />
            </SelectTrigger>
            <SelectContent>
              {services.map((s) => (
                <SelectItem key={s.id} value={s.id}>
                  {s.label} ({count(s.id)}){s.enabled ? "" : " · not offered"}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </SectionCard>
      {selected ? (
        <ChecklistServiceCard
          key={selected.id}
          service={{ id: selected.id, label: selected.label, items: current.items.filter((i) => i.serviceId === selected.id) }}
          canEdit={current.canEdit}
          onAction={change}
        />
      ) : (
        <PanelEmpty icon={<ClipboardList />} title="No services with planned visits" description="Services with a number of visits a year (AMC settings) get a checklist here." />
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* A contract's own list                                               */
/* ------------------------------------------------------------------ */

type ContractResponse = { migrated: boolean; services: ServiceList[]; canEdit: boolean };

/** The contract's Checklists tab: one list of every item its technicians tick, each tagged with its service. */
export function ContractChecklists({ contractId }: { contractId: string }) {
  const url = `/api/amc-contracts/${contractId}/checklists`;
  const { data, error, loading, reload } = useAmcData(() => amcRequest<ContractResponse>(url), `contract-checklists:${contractId}`);
  const [changed, setChanged] = useState<ContractResponse | null>(null);
  const [editing, setEditing] = useState<ChecklistRow | "new" | null>(null);
  const [busy, setBusy] = useState(false);
  const { confirm, dialog } = useConfirm();

  if (error) return <ErrorState title="Could not load the checklists" message={error} onRetry={reload} />;
  const current = changed ?? data;
  if (loading || !current) return <Loading />;
  if (!current.migrated) {
    return (
      <SectionCard icon={<ListChecks />} title="Checklist" bodyClassName="px-5 pb-5">
        <p className="text-muted-foreground text-sm">{NOT_SET_UP}</p>
      </SectionCard>
    );
  }
  if (!current.services.length) {
    return (
      <SectionCard icon={<ListChecks />} title="Checklist" bodyClassName="px-5 pb-5">
        <PanelEmpty icon={<ClipboardList />} title="No planned visits on this contract" description="A checklist is kept for the services with planned visits." />
      </SectionCard>
    );
  }

  const services = current.services;
  const serviceIds = services.map((s) => s.id);
  const labelOf = (id: string) => services.find((s) => s.id === id)?.label ?? id;
  const allItems = services.flatMap((s) => s.items);
  const rows = checklistRows(serviceIds, allItems.filter((i) => i.active));
  const removedRows = checklistRows(serviceIds, allItems.filter((i) => !i.active));
  const withPhoto = rows.filter((r) => r.photoRequired).length;
  const tagsOf = (r: ChecklistRow) => (r.allServices && services.length > 1 ? ["All services"] : r.serviceIds.map(labelOf));

  /* Several changes (one per service), then one toast; the list shows the last answer. */
  const runAll = async (actions: ChecklistAction[], success: string) => {
    if (!actions.length) return true;
    setBusy(true);
    try {
      let next: ContractResponse | null = null;
      for (const action of actions) next = await amcRequest<ContractResponse>(url, { method: "POST", body: JSON.stringify(action) });
      if (next) setChanged(next);
      toast.success(success);
      return true;
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not change the checklist.");
      reload();
      setChanged(null);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const remove = async (row: ChecklistRow) => {
    const ok = await confirm({
      title: `Remove "${row.label}"?`,
      description: "Technicians stop seeing it on this contract's visits from their next job sheet. Sheets already submitted keep it. You can restore it.",
      confirmText: "Remove",
      variant: "destructive",
    });
    if (ok) await runAll(row.items.map((i) => ({ action: "remove", id: i.id })), "Removed.");
  };

  const canEdit = current.canEdit;
  return (
    <SectionCard
      icon={<ListChecks />}
      title="Checklist"
      description={rows.length ? `${rows.length} item${rows.length === 1 ? "" : "s"}, ${withPhoto} with a photo as proof` : "What the technician ticks on each planned visit."}
      action={
        canEdit ? (
          <Button size="sm" onClick={() => setEditing("new")} disabled={busy}>
            <Plus className="size-4" />
            Add item
          </Button>
        ) : null
      }
      bodyClassName={rows.length ? "border-t" : "px-5 pb-5"}
    >
      {rows.length === 0 ? (
        <PanelEmpty icon={<ClipboardList />} title="No checklist yet" description="Add the items the technician must tick on each visit, for one service or for all of them." />
      ) : (
        <ol className="divide-y">
          {rows.map((row, index) => (
            <li key={row.key} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-5 py-3 sm:flex-nowrap">
              <span className="text-muted-foreground w-6 shrink-0 text-right text-sm tabular-nums">{index + 1}.</span>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium">{row.label}</p>
                {row.category ? <p className="text-muted-foreground text-xs">{row.category}</p> : null}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {tagsOf(row).map((t) => (
                  <ServiceTag key={t}>{t}</ServiceTag>
                ))}
                {row.photoRequired ? <PhotoBadge /> : null}
              </div>
              {canEdit ? (
                <div className="flex shrink-0 items-center">
                  <Button variant="ghost" size="icon" className="size-8" aria-label={`Edit ${row.label}`} disabled={busy} onClick={() => setEditing(row)}>
                    <Pencil className="size-4" />
                  </Button>
                  <Button variant="ghost" size="icon" className="size-8" aria-label={`Remove ${row.label}`} disabled={busy} onClick={() => void remove(row)}>
                    <Trash2 className="size-4" />
                  </Button>
                </div>
              ) : null}
            </li>
          ))}
        </ol>
      )}
      {removedRows.length && canEdit ? (
        <RemovedList
          className={rows.length ? "border-t px-5 py-3" : "pt-3"}
          rows={removedRows.map((r) => ({ key: r.key, label: r.label, tag: tagsOf(r).join(", ") }))}
          disabled={busy}
          onRestore={(key) => {
            const row = removedRows.find((r) => r.key === key);
            if (row) void runAll(row.items.map((i) => ({ action: "restore", id: i.id })), "Restored.");
          }}
        />
      ) : null}

      {editing ? (
        <ContractItemDialog
          key={editing === "new" ? "new" : editing.key}
          row={editing === "new" ? null : editing}
          services={services}
          onClose={() => setEditing(null)}
          onSave={(targetIds, value) => runAll(rowSaveActions(editing === "new" ? null : editing, targetIds, value), editing === "new" ? "Added." : "Saved.")}
        />
      ) : null}
      {dialog}
    </SectionCard>
  );
}

/** Add or edit an item on the contract's list: what to check, and for which service (or all of them). */
function ContractItemDialog({
  row,
  services,
  onClose,
  onSave,
}: {
  row: ChecklistRow | null;
  services: ServiceList[];
  onClose: () => void;
  onSave: (serviceIds: string[], value: ItemValue) => Promise<boolean>;
}) {
  /* An item already on some (not all) of several services keeps them unless another choice is made. */
  const partial = row && !row.allServices && row.serviceIds.length > 1;
  const initialService = !row ? (services.length === 1 ? services[0].id : ALL) : row.allServices ? ALL : partial ? KEEP : row.serviceIds[0];
  const [service, setService] = useState<string>(initialService);
  const [label, setLabel] = useState(row?.label ?? "");
  const [category, setCategory] = useState(row?.category ?? "");
  const [photoRequired, setPhotoRequired] = useState(row?.photoRequired ?? true);
  const [busy, setBusy] = useState(false);
  const target = service === ALL ? services.map((s) => s.id) : service === KEEP ? (row?.serviceIds ?? []) : [service];
  const save = async () => {
    setBusy(true);
    const ok = await onSave(target, { label: label.trim(), category: category.trim() || null, photoRequired });
    setBusy(false);
    if (ok) onClose();
  };
  return (
    <SectionDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={row ? "Edit checklist item" : "Add a checklist item"}
      description="What the technician checks and ticks on each visit of the service."
      busy={busy}
      submit={
        <SubmitButton onClick={() => void save()} disabled={!label.trim() || !target.length} pending={busy} pendingLabel="Saving…">
          {row ? "Save" : "Add item"}
        </SubmitButton>
      }
    >
      <Field id="checklist-service" label="Service">
        <Select value={service} onValueChange={setService}>
          <SelectTrigger id="checklist-service" className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {services.length > 1 ? <SelectItem value={ALL}>All services</SelectItem> : null}
            {partial ? <SelectItem value={KEEP}>{row.serviceIds.map((id) => services.find((s) => s.id === id)?.label ?? id).join(", ")}</SelectItem> : null}
            {services.map((s) => (
              <SelectItem key={s.id} value={s.id}>
                {s.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
      <ItemFields label={label} setLabel={setLabel} category={category} setCategory={setCategory} photoRequired={photoRequired} setPhotoRequired={setPhotoRequired} />
    </SectionDialog>
  );
}
