"use client";

import { useState } from "react";
import { ArrowDown, ArrowUp, Camera, ClipboardList, ClipboardPaste, ListChecks, Pencil, Plus, RotateCcw, Trash2, Undo2 } from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { SectionCard } from "@/components/dashboard/shared/kaizen";
import { ErrorState, ListSkeleton, SectionSkeleton, SubmitButton, useConfirm } from "@/components/dashboard/shared/kaizen-states";
import { amcRequest } from "@/lib/amc/http-cache";
import { parseChecklistPaste, type ChecklistAction, type ChecklistItem } from "@/lib/amc/ppm-checklist";

import { Field, PanelEmpty, SectionDialog } from "./call-out-shared";
import { useAmcData } from "./use-amc-data";

/*
  PPM checklists (2 Dec 2026, item 13): the standard list per service in
  AMC configuration, and each contract's own copy on its Checklists tab.
  The technician ticks every item on the phone, with a photo where the item
  asks for one; the service report lists them with their photos.
*/

type ServiceList = { id: string; label: string; items: ChecklistItem[]; hasTemplate?: boolean };
type Mode = "template" | "contract";

/** One service's list: its items in order, with add / paste in the header and edit, move, remove per row. */
function ChecklistServiceCard({
  service,
  mode,
  canEdit,
  onAction,
}: {
  service: ServiceList;
  mode: Mode;
  canEdit: boolean;
  onAction: (action: ChecklistAction) => Promise<boolean>;
}) {
  const active = service.items.filter((i) => i.active).sort((a, b) => a.sortOrder - b.sortOrder);
  const removed = service.items.filter((i) => !i.active);
  const [showRemoved, setShowRemoved] = useState(false);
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
      description:
        mode === "contract"
          ? "Technicians stop seeing it on this contract's visits from their next job sheet. Sheets already submitted keep it. You can restore it."
          : "Contracts copied from now on leave it out; contracts already copied keep their own list. You can restore it.",
      confirmText: "Remove",
      variant: "destructive",
    });
    if (ok) await run(item.id, { action: "remove", id: item.id });
  };
  const reset = async () => {
    const ok = await confirm({
      title: `Make ${service.label}'s list again from the standard?`,
      description: "Items added on this contract are removed and the standard items come back as they are in AMC configuration. Removed items can be restored.",
      confirmText: "Reset the list",
    });
    if (ok) await run("reset", { action: "reset", serviceId: service.id });
  };

  const actions = canEdit ? (
    <div className="flex flex-wrap items-center gap-2">
      {mode === "contract" && service.hasTemplate ? (
        <Button variant="ghost" size="sm" onClick={() => void reset()} disabled={busyId !== null}>
          <RotateCcw className="size-4" />
          <span className="hidden sm:inline">Reset to standard</span>
        </Button>
      ) : null}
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
        <PanelEmpty
          icon={<ClipboardList />}
          title="No checklist yet"
          description={
            mode === "contract"
              ? service.hasTemplate === false
                ? "This service has no standard checklist in AMC configuration yet. Add items here for this contract, or add the standard list and it is copied here."
                : "Add the items the technician must tick on each visit."
              : "Add items one by one, or paste the list: one item per line, \"Category | Item\" to group them."
          }
        />
      ) : (
        <ol className="divide-y">
          {active.map((item, index) => (
            <li key={item.id} className="flex items-start gap-3 px-5 py-3">
              <span className="text-muted-foreground w-6 shrink-0 pt-0.5 text-right text-sm tabular-nums">{index + 1}.</span>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium">{item.label}</p>
                {item.category ? <p className="text-muted-foreground text-xs">{item.category}</p> : null}
              </div>
              {item.photoRequired ? (
                <Badge variant="secondary" className="shrink-0 gap-1 rounded-sm border-none font-normal">
                  <Camera className="size-3" aria-hidden />
                  Photo
                </Badge>
              ) : null}
              {canEdit ? (
                <div className="flex shrink-0 items-center">
                  <Button variant="ghost" size="icon" className="size-8" aria-label={`Move ${item.label} up`} disabled={index === 0 || busyId !== null} onClick={() => void run(item.id, { action: "move", id: item.id, direction: "up" })}>
                    <ArrowUp className="size-4" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-8"
                    aria-label={`Move ${item.label} down`}
                    disabled={index === active.length - 1 || busyId !== null}
                    onClick={() => void run(item.id, { action: "move", id: item.id, direction: "down" })}
                  >
                    <ArrowDown className="size-4" />
                  </Button>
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
        <div className={active.length ? "border-t px-5 py-3" : "pt-3"}>
          <Button variant="link" size="sm" className="h-auto px-0" onClick={() => setShowRemoved((v) => !v)}>
            {showRemoved ? "Hide" : "Show"} removed items ({removed.length})
          </Button>
          {showRemoved ? (
            <ul className="mt-2 grid gap-1">
              {removed.map((item) => (
                <li key={item.id} className="flex items-center justify-between gap-3 text-sm">
                  <span className="text-muted-foreground line-through">{item.label}</span>
                  <Button variant="ghost" size="sm" disabled={busyId !== null} onClick={() => void run(item.id, { action: "restore", id: item.id })}>
                    <Undo2 className="size-4" />
                    Restore
                  </Button>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      {editing ? (
        <ItemDialog
          key={editing === "new" ? "new" : editing.id}
          item={editing === "new" ? null : editing}
          serviceLabel={service.label}
          onClose={() => setEditing(null)}
          onSave={(value) =>
            onAction(editing === "new" ? { action: "add", serviceId: service.id, ...value } : { action: "update", id: editing.id, ...value })
          }
        />
      ) : null}
      {pasting ? <PasteDialog serviceLabel={service.label} onClose={() => setPasting(false)} onSave={(items, photoRequired) => onAction({ action: "import", serviceId: service.id, items, photoRequired })} /> : null}
      {dialog}
    </SectionCard>
  );
}

function ItemDialog({
  item,
  serviceLabel,
  onClose,
  onSave,
}: {
  item: ChecklistItem | null;
  serviceLabel: string;
  onClose: () => void;
  onSave: (value: { label: string; category: string | null; photoRequired: boolean }) => Promise<boolean>;
}) {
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
      toast.success(action.action === "remove" ? "Removed." : action.action === "restore" ? "Restored." : action.action === "move" ? "Moved." : "Saved.");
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

/* ------------------------------------------------------------------ */
/* AMC configuration: the standard lists                               */
/* ------------------------------------------------------------------ */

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
          mode="template"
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
/* A contract's own lists                                              */
/* ------------------------------------------------------------------ */

type ContractResponse = { migrated: boolean; services: ServiceList[]; canEdit: boolean };

/** The contract's Checklists tab: each of its PPM services with the items its technicians tick. */
export function ContractChecklists({ contractId }: { contractId: string }) {
  const url = `/api/amc-contracts/${contractId}/checklists`;
  const { data, error, loading, reload } = useAmcData(() => amcRequest<ContractResponse>(url), `contract-checklists:${contractId}`);
  const [changed, setChanged] = useState<ContractResponse | null>(null);
  const change = useChecklistChange<ContractResponse>(url, "POST", setChanged);

  if (error) return <ErrorState title="Could not load the checklists" message={error} onRetry={reload} />;
  const current = changed ?? data;
  if (loading || !current) return <Loading />;
  if (!current.migrated) {
    return (
      <SectionCard icon={<ListChecks />} title="Checklists" bodyClassName="px-5 pb-5">
        <p className="text-muted-foreground text-sm">{NOT_SET_UP}</p>
      </SectionCard>
    );
  }
  if (!current.services.length) {
    return (
      <SectionCard icon={<ListChecks />} title="Checklists" bodyClassName="px-5 pb-5">
        <PanelEmpty icon={<ClipboardList />} title="No planned visits on this contract" description="A checklist is kept for each service with planned visits." />
      </SectionCard>
    );
  }
  return (
    <div className="flex flex-col gap-4">
      {current.services.map((s) => (
        <ChecklistServiceCard key={s.id} service={s} mode="contract" canEdit={current.canEdit} onAction={change} />
      ))}
    </div>
  );
}
