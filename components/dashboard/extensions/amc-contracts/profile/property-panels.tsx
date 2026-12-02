"use client";

import { useEffect, useMemo, useState } from "react";
import { Archive, ClipboardList, EllipsisVerticalIcon, FileText, History, KeyRound, ShieldCheck, SquarePen, Plus, Power, Trash2, Wrench } from "lucide-react";
import { toast } from "sonner";
import type { ColumnDef } from "@tanstack/react-table";

import { DataTable } from "@/components/data-table";
import { SectionCard } from "@/components/dashboard/shared/kaizen";
import { ActionDialogContent, ErrorState, ListSkeleton, SubmitButton, useConfirm } from "@/components/dashboard/shared/kaizen-states";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { EmptyState } from "@/components/ui/empty-state";
import { IdentityCell } from "@/components/ui/entity-avatar";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import DateSelect from "@/components/ui/date-select";
import TimeSelect from "@/components/ui/time-select";
import {
  ACCESS_TYPES,
  ACCESS_TYPE_LABELS,
  ASSET_CONDITIONS,
  ASSET_TYPE_SUGGESTIONS,
  MONTHS,
  TRADES,
  TRADE_LABELS,
  WEEKDAY_SHORT,
} from "@/lib/amc/client-profile";
import {
  clientProfileService,
  type AccessRuleInput,
  type AccessRuleRecord,
  type AssetInput,
  type AssetRecord,
  type ScopeItemInput,
  type ScopeItemRecord,
} from "@/modules/amc-contracts/client-profile-service";
import { amcSettingsService } from "@/modules/amc-submissions/services/amc-settings-service";

import { formatContractDate } from "../contract-status";
import { useAmcData } from "../use-amc-data";
import { AssetHistoryDialog } from "./asset-history-dialog";
import { useDialog } from "./use-dialog";
import { PassTypeBadges, PassTypeFields, newPassType, passTypeOf, type PassType } from "../pass-fields";
import { formatPhone } from "@/lib/phone/format-phone";
import { AmcPhoneInput } from "@/components/dashboard/extensions/amc/components/amc-phone-input";
import { TruncatedText } from "@/components/ui/truncated-text";

const noop = () => undefined;
const nul = (v: string | null | undefined) => (v && v.trim() ? v.trim() : null);
const CONDITION_TONE: Record<string, string> = {
  good: "bg-success/10 text-success",
  fair: "bg-brand-50 text-brand",
  poor: "bg-warning/10 text-warning",
  critical: "bg-danger/10 text-danger",
  unknown: "bg-mist text-ink-soft",
};

/** The kebab every row's actions sit behind (role-actions.tsx). */
function RowMenu({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" className="size-8">
          <EllipsisVerticalIcon className="size-4" />
          <span className="sr-only">{label}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">{children}</DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Runs a dialog's save: a toast on failure, closed on success. */
async function runSave(setBusy: (busy: boolean) => void, work: () => Promise<void>, close: () => void) {
  setBusy(true);
  try {
    await work();
    close();
  } catch (e) {
    toast.error(e instanceof Error ? e.message : "Could not save");
  } finally {
    setBusy(false);
  }
}

/* ------------------------------------------------------------------ */
/* Asset register (DEV-361)                                            */
/* ------------------------------------------------------------------ */

/* A retired asset's row stays on the list, greyed out. */
function Faded({ asset, children }: { asset: AssetRecord; children: React.ReactNode }) {
  return asset.status === "retired" ? <div className="opacity-60">{children}</div> : <>{children}</>;
}

/* The asset register's columns; the row menu opens history, edit and retire. */
function assetColumns({
  canEdit,
  onHistory,
  onEdit,
  onRetire,
}: {
  canEdit: boolean;
  onHistory: (a: AssetRecord) => void;
  onEdit: (a: AssetRecord) => void;
  onRetire: (a: AssetRecord) => void;
}): ColumnDef<AssetRecord>[] {
  return [
    {
      id: "asset",
      header: "Asset",
      cell: ({ row }) => {
        const a = row.original;
        return (
          <Faded asset={a}>
            <IdentityCell
              title={a.assetType}
              subtitle={
                a.status === "retired"
                  ? `Retired ${a.retiredAt ? formatContractDate(a.retiredAt.slice(0, 10)) : ""}: ${a.retiredReason ?? ""}`
                  : a.installedOn
                    ? `Installed ${formatContractDate(a.installedOn)}`
                    : null
              }
              icon={Wrench}
            />
          </Faded>
        );
      },
    },
    {
      id: "trade",
      header: "Trade",
      cell: ({ row }) => <Faded asset={row.original}>{TRADE_LABELS[row.original.trade as keyof typeof TRADE_LABELS] ?? row.original.trade}</Faded>,
    },
    {
      id: "quantity",
      header: "Qty",
      cell: ({ row }) => (
        <Faded asset={row.original}>
          <span className="tabular-nums">{row.original.quantity}</span>
        </Faded>
      ),
    },
    {
      id: "location",
      header: "Location",
      cell: ({ row }) => <Faded asset={row.original}>{row.original.location ?? "—"}</Faded>,
    },
    {
      id: "makeModel",
      header: "Make / model",
      cell: ({ row }) => <Faded asset={row.original}>{[row.original.make, row.original.model].filter(Boolean).join(" ") || "—"}</Faded>,
    },
    {
      id: "serial",
      header: "Serial",
      cell: ({ row }) => (
        <Faded asset={row.original}>
          <span className="font-mono text-xs">{row.original.serialNo ?? "—"}</span>
        </Faded>
      ),
    },
    {
      id: "condition",
      header: "Condition",
      cell: ({ row }) => (
        <Faded asset={row.original}>
          <Badge variant="secondary" className={`border-0 font-medium capitalize ${CONDITION_TONE[row.original.condition] ?? ""}`}>
            {row.original.condition}
          </Badge>
        </Faded>
      ),
    },
    {
      id: "actions",
      header: "",
      cell: ({ row }) => {
        const a = row.original;
        return (
          <Faded asset={a}>
            <RowMenu label={`Actions for ${a.assetType}`}>
              <DropdownMenuItem onClick={() => onHistory(a)}>
                <History className="size-4" />
                History
              </DropdownMenuItem>
              {canEdit && a.status === "active" ? (
                <>
                  <DropdownMenuItem onClick={() => onEdit(a)}>
                    <SquarePen className="size-4" />
                    Edit
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => onRetire(a)} className="text-destructive focus:text-destructive">
                    <Archive className="size-4" />
                    Retire
                  </DropdownMenuItem>
                </>
              ) : null}
            </RowMenu>
          </Faded>
        );
      },
    },
  ];
}

export function AssetsPanel({ propertyId, canEdit }: { propertyId: string; canEdit: boolean }) {
  const { data, error, loading, reload } = useAmcData(() => clientProfileService.assets(propertyId), `assets|${propertyId}`);
  const editing = useDialog<AssetRecord | "new">();
  const retiring = useDialog<AssetRecord>();
  const history = useDialog<AssetRecord>();
  const [showRetired, setShowRetired] = useState(false);
  const canAdd = canEdit && data?.migrated !== false;
  const columns = useMemo(
    () => assetColumns({ canEdit, onHistory: history.show, onEdit: editing.show, onRetire: retiring.show }),
    [canEdit, history.show, editing.show, retiring.show],
  );

  const all = data?.assets ?? [];
  const assets = all.filter((a) => showRetired || a.status === "active");
  const activeUnits = all.filter((a) => a.status === "active").reduce((sum, a) => sum + a.quantity, 0);

  return (
    <SectionCard
      icon={<Wrench />}
      title="Asset register"
      description={`Type, location, make, model, serial number and condition. ${activeUnits ? `${activeUnits} active ${activeUnits === 1 ? "unit" : "units"}.` : ""}`}
      bodyClassName="border-t"
      action={
        <div className="flex items-center gap-2">
          {all.some((a) => a.status === "retired") ? (
            <Button size="sm" variant="ghost" onClick={() => setShowRetired((v) => !v)}>
              {showRetired ? "Hide retired" : "Show retired"}
            </Button>
          ) : null}
          {canAdd ? (
            <Button size="sm" variant="outline" onClick={() => editing.show("new")}>
              <Plus className="size-4" />
              Add asset
            </Button>
          ) : null}
        </div>
      }
    >
      {error ? (
        <div className="p-5">
          <ErrorState title="Could not load the assets" message={error} onRetry={reload} />
        </div>
      ) : loading ? (
        <ListSkeleton rows={4} />
      ) : data?.migrated === false ? (
        <p className="text-muted-foreground px-5 py-4 text-sm">The asset register arrives with the Phase 2 database update (20261007120000).</p>
      ) : (
        <DataTable
          columns={columns}
          data={assets}
          loading={false}
          rowCount={assets.length}
          pageSize={500}
          currentPage={0}
          onPageChange={noop}
          onPageSizeChange={noop}
          onGlobalFilterChange={noop}
          emptyState={
            <EmptyState
              icon={<Wrench className="size-5" />}
              title="No assets yet"
              description="List the AC units by type and count, water heaters, pumps and boards. Visits and call outs build each asset's history."
              action={canAdd ? { label: "Add asset", onClick: () => editing.show("new") } : undefined}
            />
          }
        />
      )}
      <AssetDialog
        key={editing.key}
        open={editing.open}
        onOpenChange={editing.onOpenChange}
        initial={editing.target === "new" ? null : editing.target}
        onSave={async (input) => {
          const target = editing.target;
          if (!target || target === "new") await clientProfileService.addAsset(propertyId, input);
          else await clientProfileService.updateAsset(propertyId, target.id, input);
          toast.success("Asset saved");
          reload();
        }}
      />
      <ReasonDialog
        key={`retire-${retiring.key}`}
        open={retiring.open}
        onOpenChange={retiring.onOpenChange}
        title={`Retire ${retiring.target?.assetType ?? "this asset"}?`}
        description="Takes it off the active register; its details and history are kept."
        label="Why is it retired?"
        placeholder="e.g. Replaced with a new unit"
        confirm="Retire"
        onSave={async (reason) => {
          if (!retiring.target) return;
          await clientProfileService.retireAsset(propertyId, retiring.target.id, reason);
          toast.success("Asset retired");
          reload();
        }}
      />
      <AssetHistoryDialog key={`history-${history.key}`} open={history.open} onOpenChange={history.onOpenChange} propertyId={propertyId} asset={history.target} />
    </SectionCard>
  );
}

function AssetDialog({
  open,
  onOpenChange,
  initial,
  onSave,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initial: AssetRecord | null;
  onSave: (input: AssetInput) => Promise<void>;
}) {
  const [v, setV] = useState<AssetInput>(
    initial
      ? {
          assetType: initial.assetType,
          trade: initial.trade,
          quantity: initial.quantity,
          location: initial.location,
          make: initial.make,
          model: initial.model,
          serialNo: initial.serialNo,
          capacity: initial.capacity,
          installedOn: initial.installedOn,
          condition: initial.condition,
          notes: initial.notes,
        }
      : { assetType: "", trade: "ac", quantity: 1, condition: "unknown" },
  );
  const [busy, setBusy] = useState(false);
  const text = (k: keyof AssetInput) => (e: { target: { value: string } }) => setV((x) => ({ ...x, [k]: e.target.value }));
  const suggestions = ASSET_TYPE_SUGGESTIONS[v.trade as keyof typeof ASSET_TYPE_SUGGESTIONS] ?? [];
  /* A serial number is one machine: the quantity is 1 while one is entered (the server refuses anything else). */
  const hasSerial = Boolean(v.serialNo?.trim());

  const save = () =>
    runSave(
      setBusy,
      () =>
        onSave({
        ...v,
        assetType: v.assetType.trim(),
        location: nul(v.location),
        make: nul(v.make),
        model: nul(v.model),
        serialNo: nul(v.serialNo),
        capacity: nul(v.capacity),
        installedOn: v.installedOn || null,
        notes: nul(v.notes),
        }),
      () => onOpenChange(false),
    );

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <ActionDialogContent busy={busy} className="max-h-[88vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{initial ? "Edit asset" : "Add asset"}</DialogTitle>
          <DialogDescription>Saves the asset on this property&apos;s register. Identical units can be one row with a quantity; a serial number means one unit.</DialogDescription>
        </DialogHeader>
        <div className="grid gap-4 py-2 sm:grid-cols-2">
          <div className="grid gap-1.5">
            <Label>Trade</Label>
            <Select value={v.trade} onValueChange={(trade) => setV((x) => ({ ...x, trade }))}>
              <SelectTrigger aria-label="Trade" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {TRADES.map((t) => (
                  <SelectItem key={t} value={t}>
                    {TRADE_LABELS[t]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="asset-type">Asset type</Label>
            <Input id="asset-type" list="asset-type-suggestions" value={v.assetType} onChange={text("assetType")} maxLength={80} placeholder="e.g. Split AC" />
            <datalist id="asset-type-suggestions">
              {suggestions.map((s) => (
                <option key={s} value={s} />
              ))}
            </datalist>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="asset-qty">Quantity</Label>
            <Input
              id="asset-qty"
              type="number"
              min={1}
              max={1000}
              value={hasSerial ? 1 : v.quantity}
              disabled={hasSerial}
              aria-describedby={hasSerial ? "asset-qty-hint" : undefined}
              onChange={(e) => setV((x) => ({ ...x, quantity: Math.max(1, Number(e.target.value) || 1) }))}
            />
            {hasSerial ? (
              <p id="asset-qty-hint" className="text-muted-foreground text-xs">
                One unit: a serial number belongs to one machine. Clear it to count identical units together.
              </p>
            ) : null}
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="asset-location">Location</Label>
            <Input id="asset-location" value={v.location ?? ""} onChange={text("location")} maxLength={120} placeholder="e.g. Master bedroom" />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="asset-make">Make</Label>
            <Input id="asset-make" value={v.make ?? ""} onChange={text("make")} maxLength={80} />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="asset-model">Model</Label>
            <Input id="asset-model" value={v.model ?? ""} onChange={text("model")} maxLength={80} />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="asset-serial">Serial number</Label>
            <Input
              id="asset-serial"
              value={v.serialNo ?? ""}
              maxLength={80}
              onChange={(e) => {
                const serialNo = e.target.value;
                setV((x) => ({ ...x, serialNo, quantity: serialNo.trim() ? 1 : x.quantity }));
              }}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="asset-capacity">Capacity (optional)</Label>
            <Input id="asset-capacity" value={v.capacity ?? ""} onChange={text("capacity")} maxLength={60} placeholder="e.g. 2 ton" />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="asset-installed">Installed on (optional)</Label>
            <DateSelect id="asset-installed" value={v.installedOn ?? ""} onChange={(picked) => setV((x) => ({ ...x, installedOn: picked }))} />
          </div>
          <div className="grid gap-1.5">
            <Label>Condition</Label>
            <Select value={v.condition} onValueChange={(condition) => setV((x) => ({ ...x, condition }))}>
              <SelectTrigger aria-label="Condition" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {ASSET_CONDITIONS.map((c) => (
                  /* Capitalised in the text itself: the trigger shows the item text, not its class. */
                  <SelectItem key={c} value={c}>
                    {c.charAt(0).toUpperCase() + c.slice(1)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="grid gap-1.5 sm:col-span-2">
            <Label htmlFor="asset-notes">Notes (optional)</Label>
            <Textarea id="asset-notes" rows={2} value={v.notes ?? ""} onChange={text("notes")} maxLength={1000} />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
            Cancel
          </Button>
          <SubmitButton onClick={() => void save()} pending={busy} pendingLabel="Saving…" disabled={!v.assetType.trim()}>
            {initial ? "Save changes" : "Add asset"}
          </SubmitButton>
        </DialogFooter>
      </ActionDialogContent>
    </Dialog>
  );
}

export function ReasonDialog({
  open,
  onOpenChange,
  title,
  description,
  label,
  placeholder,
  confirm,
  onSave,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  label: string;
  placeholder?: string;
  confirm: string;
  onSave: (reason: string) => Promise<void>;
}) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const save = () => runSave(setBusy, () => onSave(reason.trim()), () => onOpenChange(false));
  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <ActionDialogContent busy={busy} className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <div className="grid gap-1.5 py-2">
          <Label htmlFor="reason-text">{label}</Label>
          <Textarea id="reason-text" rows={3} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} placeholder={placeholder} />
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
            Cancel
          </Button>
          <SubmitButton variant="destructive" onClick={() => void save()} pending={busy} pendingLabel="Saving…" disabled={reason.trim().length < 3}>
            {confirm}
          </SubmitButton>
        </DialogFooter>
      </ActionDialogContent>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ */
/* Access rules (DEV-380)                                              */
/* ------------------------------------------------------------------ */

const dayList = (days: number[]) => (days.length === 0 || days.length === 7 ? "Any day" : days.map((d) => WEEKDAY_SHORT[d]).join(", "));

export function AccessRulesPanel({ propertyId, canEdit }: { propertyId: string; canEdit: boolean }) {
  const { data, error, loading, reload } = useAmcData(() => clientProfileService.accessRules(propertyId), `rules|${propertyId}`);
  const editing = useDialog<AccessRuleRecord | "new">();
  const { confirm, dialog } = useConfirm();
  const canAdd = canEdit && data?.migrated !== false;

  const toggle = async (r: AccessRuleRecord) => {
    const ok = await confirm({
      title: r.active ? `Switch off ${ACCESS_TYPE_LABELS[r.accessType as keyof typeof ACCESS_TYPE_LABELS]}?` : "Switch this rule back on?",
      description: r.active ? "Visits stop asking for it. The rule stays on record." : "Visits will ask for it again.",
      confirmText: r.active ? "Switch off" : "Switch on",
      action: async () => {
        await clientProfileService.updateAccessRule(propertyId, r.id, { ...ruleInput(r), active: !r.active });
        await clientProfileService.refreshPropertyAccess(propertyId).catch(() => undefined);
      },
    });
    if (ok) reload();
  };

  return (
    <SectionCard
      icon={<KeyRound />}
      title="Access rules"
      description="What a visit needs before it can happen: gate pass, permits, security clearance, lift booking, keys. Visits show each rule and its status."
      bodyClassName="border-t"
      action={
        canAdd ? (
          <Button size="sm" variant="outline" onClick={() => editing.show("new")}>
            <Plus className="size-4" />
            Add rule
          </Button>
        ) : null
      }
    >
      {dialog}
      {error ? (
        <div className="p-5">
          <ErrorState title="Could not load the access rules" message={error} onRetry={reload} />
        </div>
      ) : loading ? (
        <ListSkeleton rows={2} />
      ) : data?.migrated === false ? (
        <p className="text-muted-foreground px-5 py-4 text-sm">Access rules arrive with the Phase 2 database update (20261007120000).</p>
      ) : (data?.rules.length ?? 0) === 0 ? (
        <EmptyState
          icon={<KeyRound className="size-5" />}
          title="No access rules"
          description="Add the community gate pass, building permit or key collection this property needs, with the lead time."
          action={canAdd ? { label: "Add rule", onClick: () => editing.show("new") } : undefined}
        />
      ) : (
        <ul className="divide-y">
          {data!.rules.map((r) => (
            <li key={r.id} className={`flex flex-wrap items-start gap-3 px-5 py-3.5 ${r.active ? "" : "opacity-60"}`}>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{ACCESS_TYPE_LABELS[r.accessType as keyof typeof ACCESS_TYPE_LABELS] ?? r.accessType}</span>
                  <Badge variant="secondary" className="bg-brand-50 text-brand border-0 font-medium">
                    {r.leadTimeDays ? `${r.leadTimeDays} day(s) ahead` : "Same day"}
                  </Badge>
                  {!r.active ? (
                    <Badge variant="secondary" className="bg-mist text-ink-soft border-0 font-medium">
                      Off
                    </Badge>
                  ) : null}
                </div>
                <div className="text-muted-foreground mt-1 text-sm">
                  {[
                    r.issuer ? `Issued by ${r.issuer}` : null,
                    `${dayList(r.permittedDays)}${r.permittedFrom && r.permittedTo ? `, ${r.permittedFrom}–${r.permittedTo}` : ""}`,
                    r.parking ? `Parking: ${r.parking}` : null,
                    r.contactName ? `Contact: ${r.contactName}${r.contactPhone ? ` (${formatPhone(r.contactPhone)})` : ""}` : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </div>
                {r.notes ? <p className="text-muted-foreground mt-1 text-sm">{r.notes}</p> : null}
              </div>
              {canEdit ? (
                <RowMenu label="Rule actions">
                  <DropdownMenuItem onClick={() => editing.show(r)}>
                    <SquarePen className="size-4" />
                    Edit
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => void toggle(r)}>
                    <Power className="size-4" />
                    {r.active ? "Switch off" : "Switch on"}
                  </DropdownMenuItem>
                </RowMenu>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      <AccessRuleDialog
        key={editing.key}
        open={editing.open}
        onOpenChange={editing.onOpenChange}
        initial={editing.target === "new" ? null : editing.target}
        onSave={async (input) => {
          const target = editing.target;
          if (!target || target === "new") await clientProfileService.addAccessRule(propertyId, input);
          else await clientProfileService.updateAccessRule(propertyId, target.id, { ...input, active: target.active });
          /* Whether the property needs a pass decides a visit's access when it has none. */
          await clientProfileService.refreshPropertyAccess(propertyId).catch(() => undefined);
          toast.success("Access rule saved");
          reload();
        }}
      />
    </SectionCard>
  );
}

/* ------------------------------------------------------------------ */
/* Passes (17 Nov 2026)                                                */
/* ------------------------------------------------------------------ */

/**
 * The property's gate passes: a community or building pass that covers
 * every visit there while it is valid. Each is its own file with its own
 * valid-until and note; visits count them with their own passes.
 */
export function PropertyPassesPanel({ propertyId, canEdit }: { propertyId: string; canEdit: boolean }) {
  const { data, error, loading, reload } = useAmcData(() => clientProfileService.propertyPasses(propertyId), `property-pass-list|${propertyId}`);
  const passes = data?.passes ?? [];
  /* The rules a pass can be for (17 Nov 2026). */
  const rulesData = useAmcData(() => clientProfileService.accessRules(propertyId), `property-pass-rules|${propertyId}`);
  const rules = (rulesData.data?.rules ?? []).filter((r) => r.active).map((r) => ({ id: r.id, accessType: r.accessType, issuer: r.issuer }));
  const [passType, setPassType] = useState<PassType>({ ruleId: null, status: "pending", touched: false });
  const { confirm, dialog } = useConfirm();
  const [open, setOpen] = useState<"new" | { id: string; fileName: string } | null>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [validUntil, setValidUntil] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const today = new Date().toISOString().slice(0, 10);

  const startAdd = () => {
    setFiles([]);
    setValidUntil("");
    setNote("");
    setPassType(newPassType(rules));
    setOpen("new");
  };
  const startEdit = (d: (typeof passes)[number]) => {
    setValidUntil(d.expiresOn ?? "");
    setNote(d.notes ?? "");
    setPassType(passTypeOf(d));
    setOpen({ id: d.id, fileName: d.fileName });
  };
  const typeInput = () => (data?.passTypes ? { accessRuleId: passType.ruleId, accessStatus: passType.status } : {});
  const save = () =>
    runSave(
      setBusy,
      async () => {
        if (open === "new") {
          for (const file of files) {
            const { document } = await clientProfileService.uploadDocument({
              file,
              level: "property",
              entityId: propertyId,
              category: "Gate pass",
              title: `Gate pass: ${file.name}`,
              expiresOn: validUntil || null,
              notes: note.trim() || null,
            });
            /* Its access type and status; the visits there follow. */
            if (data?.passTypes) await clientProfileService.updatePropertyPass(propertyId, { documentId: document.id, validUntil: validUntil || null, note: note.trim() || null, ...typeInput() });
          }
          if (!data?.passTypes) await clientProfileService.refreshPropertyAccess(propertyId);
          toast.success(files.length === 1 ? "Pass added" : `${files.length} passes added`);
        } else if (open) {
          await clientProfileService.updatePropertyPass(propertyId, { documentId: open.id, validUntil: validUntil || null, note: note.trim() || null, ...typeInput() });
          toast.success("Pass saved");
        }
        reload();
      },
      () => setOpen(null),
    );
  const remove = (d: { id: string; fileName: string }) =>
    void confirm({
      title: `Remove ${d.fileName}?`,
      description: "It no longer counts for visits to this property. The file stays on record.",
      confirmText: "Remove pass",
      action: async () => {
        await clientProfileService.removePropertyPass(propertyId, d.id);
        toast.success("Pass removed");
        reload();
      },
    });
  const openFile = async (id: string) => {
    try {
      const { url } = await clientProfileService.documentUrl(id);
      window.open(url, "_blank", "noopener");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not open the pass");
    }
  };

  return (
    <SectionCard
      icon={<ShieldCheck />}
      title="Passes"
      description="Community or building passes for this property. A pass valid on a visit's day covers that visit; a visit can also have passes of its own."
      bodyClassName="border-t"
      action={
        canEdit ? (
          <Button size="sm" variant="outline" onClick={startAdd}>
            <Plus className="size-4" />
            Add pass
          </Button>
        ) : null
      }
    >
      {dialog}
      {error ? (
        <div className="p-5">
          <ErrorState title="Could not load the passes" message={error} onRetry={reload} />
        </div>
      ) : loading && !data ? (
        <ListSkeleton rows={2} />
      ) : passes.length === 0 ? (
        <EmptyState
          icon={<ShieldCheck className="size-5" />}
          title="No passes"
          description="Add the community gate pass or building permit this property holds, with how long it is valid."
          action={canEdit ? { label: "Add pass", onClick: startAdd } : undefined}
        />
      ) : (
        <ul className="divide-y">
          {passes.map((d) => {
            const ranOut = d.expiresOn !== null && d.expiresOn < today;
            return (
              <li key={d.id} className="flex flex-wrap items-center gap-3 px-5 py-3.5">
                <span aria-hidden className="bg-muted/50 text-muted-foreground flex size-9 shrink-0 items-center justify-center rounded-md border">
                  <FileText className="size-4" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate font-medium" title={d.fileName}>{d.fileName}</span>
                    <Badge variant="secondary" className={`border-0 font-medium ${ranOut ? "bg-warning/10 text-warning" : "bg-success/10 text-success"}`}>
                      {d.expiresOn ? (ranOut ? `Ran out ${formatContractDate(d.expiresOn)}` : `Valid until ${formatContractDate(d.expiresOn)}`) : "No end date"}
                    </Badge>
                    {data?.passTypes ? <PassTypeBadges pass={d} rules={rules} /> : null}
                  </div>
                  {d.notes ? <p className="mt-0.5 text-sm whitespace-pre-wrap">{d.notes}</p> : null}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <Button size="sm" variant="outline" onClick={() => void openFile(d.id)}>
                    Open
                  </Button>
                  {canEdit ? (
                    <>
                      <Button size="icon" variant="ghost" className="size-8" title="Change the date or note" aria-label={`Change ${d.fileName}`} onClick={() => startEdit(d)}>
                        <SquarePen className="size-4" />
                      </Button>
                      <Button size="icon" variant="ghost" className="text-destructive size-8" title="Remove the pass" aria-label={`Remove ${d.fileName}`} onClick={() => remove(d)}>
                        <Trash2 className="size-4" />
                      </Button>
                    </>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <Dialog open={open !== null} onOpenChange={(next) => !busy && !next && setOpen(null)}>
        <ActionDialogContent busy={busy} className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{open === "new" ? "Add pass" : "Change the pass"}</DialogTitle>
            <DialogDescription>{open && open !== "new" ? open.fileName : "The pass or permit this property holds. Several files can share one date and note."}</DialogDescription>
          </DialogHeader>
          <div className="grid gap-4 py-2">
            {open === "new" ? (
              <div className="grid gap-1.5">
                <Label htmlFor="property-pass-files">Files</Label>
                <Input id="property-pass-files" type="file" multiple accept=".pdf,.png,.jpg,.jpeg,.webp" onChange={(e) => setFiles(Array.from(e.target.files ?? []))} />
                <p className="text-muted-foreground text-xs">{files.length ? files.map((f) => f.name).join(", ") : "Choose one or more: PDF or photos."}</p>
              </div>
            ) : null}
            <div className="grid gap-1.5">
              <Label htmlFor="property-pass-until">Valid until (optional)</Label>
              <DateSelect id="property-pass-until" value={validUntil} onChange={setValidUntil} />
              <p className="text-muted-foreground text-xs">Leave empty if it has no end date.</p>
            </div>
            {data?.passTypes ? <PassTypeFields rules={rules} value={passType} onChange={setPassType} disabled={busy} /> : null}
            <div className="grid gap-1.5">
              <Label htmlFor="property-pass-note">Note (optional)</Label>
              <Textarea id="property-pass-note" rows={2} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Gate number, who issued it, anything the crew should know" />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(null)} disabled={busy}>
              Cancel
            </Button>
            <SubmitButton onClick={() => void save()} pending={busy} pendingLabel={open === "new" ? "Uploading…" : "Saving…"} disabled={open === "new" && files.length === 0}>
              {open === "new" ? (files.length > 1 ? `Add ${files.length} passes` : "Add pass") : "Save pass"}
            </SubmitButton>
          </DialogFooter>
        </ActionDialogContent>
      </Dialog>
    </SectionCard>
  );
}

const ruleInput = (r: AccessRuleRecord): AccessRuleInput => ({
  accessType: r.accessType,
  issuer: r.issuer,
  leadTimeDays: r.leadTimeDays,
  permittedDays: r.permittedDays,
  permittedFrom: r.permittedFrom,
  permittedTo: r.permittedTo,
  parking: r.parking,
  contactName: r.contactName,
  contactPhone: r.contactPhone,
  notes: r.notes,
});

function DayPicker({ value, onChange }: { value: number[]; onChange: (days: number[]) => void }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {WEEKDAY_SHORT.map((d, i) => (
        <label key={d} className="has-[:checked]:border-brand/30 has-[:checked]:bg-brand-50 flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 text-xs">
          <Checkbox checked={value.includes(i)} onCheckedChange={(c) => onChange(c ? [...value, i] : value.filter((x) => x !== i))} />
          {d}
        </label>
      ))}
    </div>
  );
}

/* Also opened from a visit's Access tab (17 Nov 2026), to add a rule without leaving the visit. */
export function AccessRuleDialog({
  open,
  onOpenChange,
  initial,
  onSave,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initial: AccessRuleRecord | null;
  onSave: (input: AccessRuleInput) => Promise<void>;
}) {
  const [v, setV] = useState<AccessRuleInput>(initial ? ruleInput(initial) : { accessType: "community_gate_pass", leadTimeDays: 2, permittedDays: [] });
  const [busy, setBusy] = useState(false);
  const text = (k: keyof AccessRuleInput) => (e: { target: { value: string } }) => setV((x) => ({ ...x, [k]: e.target.value }));
  const save = () =>
    runSave(
      setBusy,
      () =>
        onSave({
        ...v,
        issuer: nul(v.issuer),
        permittedFrom: v.permittedFrom || null,
        permittedTo: v.permittedTo || null,
        parking: nul(v.parking),
        contactName: nul(v.contactName),
        contactPhone: nul(v.contactPhone),
        notes: nul(v.notes),
        }),
      () => onOpenChange(false),
    );
  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <ActionDialogContent busy={busy} className="max-h-[88vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{initial ? "Edit access rule" : "Add access rule"}</DialogTitle>
          <DialogDescription>Saves what a visit to this property needs. The lead time decides when the access to-do appears before a visit.</DialogDescription>
        </DialogHeader>
        <div className="grid gap-4 py-2 sm:grid-cols-2">
          <div className="grid gap-1.5">
            <Label>Access type</Label>
            <Select value={v.accessType} onValueChange={(accessType) => setV((x) => ({ ...x, accessType }))}>
              <SelectTrigger aria-label="Access type" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {ACCESS_TYPES.map((t) => (
                  <SelectItem key={t} value={t}>
                    {ACCESS_TYPE_LABELS[t]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="rule-lead">Lead time (days)</Label>
            <Input id="rule-lead" type="number" min={0} max={90} value={v.leadTimeDays} onChange={(e) => setV((x) => ({ ...x, leadTimeDays: Math.max(0, Number(e.target.value) || 0) }))} />
          </div>
          <div className="grid gap-1.5 sm:col-span-2">
            <Label htmlFor="rule-issuer">Issued by (optional)</Label>
            <Input id="rule-issuer" value={v.issuer ?? ""} onChange={text("issuer")} maxLength={200} placeholder="e.g. Emaar community management" />
          </div>
          <div className="grid gap-1.5 sm:col-span-2">
            <Label>Permitted days (none ticked = any day)</Label>
            <DayPicker value={v.permittedDays} onChange={(permittedDays) => setV((x) => ({ ...x, permittedDays }))} />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="rule-from">From (optional)</Label>
            <TimeSelect id="rule-from" value={v.permittedFrom ?? ""} onChange={(picked) => setV((x) => ({ ...x, permittedFrom: picked }))} />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="rule-to">To (optional)</Label>
            <TimeSelect id="rule-to" value={v.permittedTo ?? ""} onChange={(picked) => setV((x) => ({ ...x, permittedTo: picked }))} />
          </div>
          <div className="grid gap-1.5 sm:col-span-2">
            <Label htmlFor="rule-parking">Parking (optional)</Label>
            <Input id="rule-parking" value={v.parking ?? ""} onChange={text("parking")} maxLength={500} />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="rule-contact">Contact (optional)</Label>
            <Input id="rule-contact" value={v.contactName ?? ""} onChange={text("contactName")} maxLength={200} />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="rule-phone">Contact phone (optional)</Label>
            <AmcPhoneInput id="rule-phone" value={v.contactPhone ?? ""} onChange={(contactPhone) => setV((x) => ({ ...x, contactPhone }))} />
          </div>
          <div className="grid gap-1.5 sm:col-span-2">
            <Label htmlFor="rule-notes">Notes (optional)</Label>
            <Textarea id="rule-notes" rows={2} value={v.notes ?? ""} onChange={text("notes")} maxLength={2000} />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
            Cancel
          </Button>
          <SubmitButton onClick={() => void save()} pending={busy} pendingLabel="Saving…">
            {initial ? "Save changes" : "Add rule"}
          </SubmitButton>
        </DialogFooter>
      </ActionDialogContent>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ */
/* Scope (DEV-360)                                                     */
/* ------------------------------------------------------------------ */

type CatalogueService = { id: string; label: string; frequencyPerYear?: number };

/** The trade a catalogue service belongs to, from its id (ac-ppm → AC). */
export function tradeForService(id: string): string {
  if (id.startsWith("ac")) return "ac";
  if (id.startsWith("plumbing")) return "plumbing";
  if (id.startsWith("electrical")) return "electrical";
  if (id.startsWith("handyman")) return "handyman";
  if (id.startsWith("civil")) return "civil";
  return "other";
}

export function useCatalogue(): CatalogueService[] {
  const [services, setServices] = useState<CatalogueService[]>([]);
  useEffect(() => {
    let gone = false;
    amcSettingsService
      .getSettings()
      .then((r) => {
        if (!gone) setServices(r.settings.services.filter((s) => s.enabled !== false).map((s) => ({ id: s.id, label: s.label, frequencyPerYear: s.frequencyPerYear })));
      })
      .catch(() => undefined);
    return () => {
      gone = true;
    };
  }, []);
  return services;
}

/* The scope's columns; the row menu edits or removes an item. */
function scopeColumns({
  canEdit,
  label,
  assetFor,
  onEdit,
  onRemove,
}: {
  canEdit: boolean;
  label: (serviceId: string) => string;
  assetFor: (assetId: string | null) => AssetRecord | undefined;
  onEdit: (i: ScopeItemRecord) => void;
  onRemove: (i: ScopeItemRecord) => void;
}): ColumnDef<ScopeItemRecord>[] {
  return [
    {
      id: "service",
      header: "Service",
      cell: ({ row }) => {
        const asset = assetFor(row.original.assetId);
        return (
          <IdentityCell
            title={label(row.original.serviceId)}
            subtitle={asset ? `For ${asset.assetType}${asset.location ? `, ${asset.location}` : ""}` : null}
            icon={ClipboardList}
          />
        );
      },
    },
    {
      id: "trade",
      header: "Trade",
      cell: ({ row }) => TRADE_LABELS[row.original.trade as keyof typeof TRADE_LABELS] ?? row.original.trade,
    },
    {
      id: "quantity",
      header: "Qty",
      cell: ({ row }) => <span className="tabular-nums">{row.original.quantity}</span>,
    },
    {
      id: "frequency",
      header: "Visits / year",
      cell: ({ row }) => <span className="tabular-nums">{row.original.frequencyPerYear ?? "—"}</span>,
    },
    {
      id: "duration",
      header: "Per visit",
      cell: ({ row }) => {
        const minutes = row.original.durationMinutes;
        return (
          <span className="tabular-nums">
            {minutes ? (minutes >= 60 ? `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ""}` : `${minutes} min`) : "—"}
          </span>
        );
      },
    },
    {
      id: "preferred",
      header: "Preferred",
      cell: ({ row }) => {
        const i = row.original;
        return (
          <span className="text-sm">
            {[i.preferredMonths.length ? i.preferredMonths.map((m) => MONTHS[m - 1]).join(", ") : null, i.preferredDays.length ? i.preferredDays.map((d) => WEEKDAY_SHORT[d]).join(", ") : null]
              .filter(Boolean)
              .join(" · ") || "—"}
          </span>
        );
      },
    },
    {
      id: "exclusions",
      header: "Exclusions",
      cell: ({ row }) => (
        <div className="text-muted-foreground max-w-56 text-sm">
          <TruncatedText>{row.original.exclusions ?? "—"}</TruncatedText>
        </div>
      ),
    },
    {
      id: "actions",
      header: "",
      cell: ({ row }) =>
        canEdit ? (
          <RowMenu label={`Actions for ${label(row.original.serviceId)}`}>
            <DropdownMenuItem onClick={() => onEdit(row.original)}>
              <SquarePen className="size-4" />
              Edit
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => onRemove(row.original)} className="text-destructive focus:text-destructive">
              <Archive className="size-4" />
              Remove
            </DropdownMenuItem>
          </RowMenu>
        ) : null,
    },
  ];
}

export function ScopePanel({ propertyId, canEdit }: { propertyId: string; canEdit: boolean }) {
  const { data, error, loading, reload } = useAmcData(() => clientProfileService.scope(propertyId), `scope|${propertyId}`);
  const assets = useAmcData(() => clientProfileService.assets(propertyId), `assets|${propertyId}`);
  const catalogue = useCatalogue();
  const editing = useDialog<ScopeItemRecord | "new">();
  const { confirm, dialog } = useConfirm();
  const canAdd = canEdit && data?.migrated !== false;
  const label = (id: string) => catalogue.find((s) => s.id === id)?.label ?? id;
  const items = (data?.items ?? []).filter((i) => i.active);

  const remove = async (i: ScopeItemRecord) => {
    const ok = await confirm({
      title: `Remove ${label(i.serviceId)} from the scope?`,
      description: "It stops being offered for proposals and the schedule. The record is kept.",
      confirmText: "Remove",
      variant: "destructive",
      action: () => clientProfileService.updateScopeItem(propertyId, i.id, { ...scopeInput(i), active: false }),
    });
    if (ok) reload();
  };

  return (
    <SectionCard
      icon={<ClipboardList />}
      title="Scope"
      description="The services this property needs, by trade, with frequency, duration, preferred months or days and exclusions. Captured once; the proposal and the PPM schedule reuse it."
      bodyClassName="border-t"
      action={
        canAdd ? (
          <Button size="sm" variant="outline" onClick={() => editing.show("new")}>
            <Plus className="size-4" />
            Add to scope
          </Button>
        ) : null
      }
    >
      {dialog}
      {error ? (
        <div className="p-5">
          <ErrorState title="Could not load the scope" message={error} onRetry={reload} />
        </div>
      ) : loading ? (
        <ListSkeleton rows={3} />
      ) : data?.migrated === false ? (
        <p className="text-muted-foreground px-5 py-4 text-sm">Scope capture arrives with the Phase 2 database update (20261007120000).</p>
      ) : (
        <DataTable
          columns={scopeColumns({
            canEdit,
            label,
            assetFor: (assetId) => assets.data?.assets.find((a) => a.id === assetId),
            onEdit: editing.show,
            onRemove: (i) => void remove(i),
          })}
          data={items}
          loading={false}
          rowCount={items.length}
          pageSize={500}
          currentPage={0}
          onPageChange={noop}
          onPageSizeChange={noop}
          onGlobalFilterChange={noop}
          emptyState={
            <EmptyState
              icon={<ClipboardList className="size-5" />}
              title="No scope yet"
              description="Add the services this property needs; the proposal starts from this list."
              action={canAdd ? { label: "Add to scope", onClick: () => editing.show("new") } : undefined}
            />
          }
        />
      )}
      <ScopeDialog
        key={editing.key}
        open={editing.open}
        onOpenChange={editing.onOpenChange}
        initial={editing.target === "new" ? null : editing.target}
        catalogue={catalogue}
        assets={(assets.data?.assets ?? []).filter((a) => a.status === "active")}
        onSave={async (input) => {
          const target = editing.target;
          if (!target || target === "new") await clientProfileService.addScopeItem(propertyId, input);
          else await clientProfileService.updateScopeItem(propertyId, target.id, { ...input, active: true });
          toast.success("Scope saved");
          reload();
        }}
      />
    </SectionCard>
  );
}

export const scopeInput = (i: ScopeItemRecord): ScopeItemInput => ({
  serviceId: i.serviceId,
  trade: i.trade,
  assetId: i.assetId,
  quantity: i.quantity,
  frequencyPerYear: i.frequencyPerYear,
  durationMinutes: i.durationMinutes,
  preferredMonths: i.preferredMonths,
  preferredDays: i.preferredDays,
  exclusions: i.exclusions,
  notes: i.notes,
});

export function ScopeDialog({
  open,
  onOpenChange,
  initial,
  catalogue,
  assets,
  onSave,
  defaults,
  lockService = false,
  title,
  description,
  lead,
  hidePlanning = false,
}: {
  /* From a proposal (1 Dec 2026, the user): no preferred months or days; planning starts after the contract is approved. */
  hidePlanning?: boolean;
  /** Opened from a proposal's line (24 Nov 2026): its own heading, and the line's equipment above the scope fields. */
  title?: string;
  description?: string;
  lead?: React.ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initial: ScopeItemRecord | null;
  catalogue: CatalogueService[];
  assets: AssetRecord[];
  onSave: (input: ScopeItemInput) => Promise<void>;
  /** A new item's starting values (the proposal's line: its service, units and visits a year). */
  defaults?: Partial<ScopeItemInput>;
  /** Opened for one service (a proposal's line): the service is not changed here. */
  lockService?: boolean;
}) {
  const [v, setV] = useState<ScopeItemInput>(
    initial ? scopeInput(initial) : { serviceId: "", trade: "ac", quantity: 1, preferredMonths: [], preferredDays: [], ...defaults },
  );
  const [busy, setBusy] = useState(false);
  const save = () => runSave(setBusy, () => onSave({ ...v, exclusions: nul(v.exclusions), notes: nul(v.notes) }), () => onOpenChange(false));
  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <ActionDialogContent busy={busy} className="max-h-[88vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{title ?? (initial ? "Edit scope item" : "Add to scope")}</DialogTitle>
          <DialogDescription>{description ?? "Saves a service this property needs. Preferred months and days set the target dates in the PPM schedule."}</DialogDescription>
        </DialogHeader>
        <div className="grid gap-4 py-2 sm:grid-cols-2">
          {lead ? <div className="grid gap-1.5 sm:col-span-2">{lead}</div> : null}
          <div className="grid gap-1.5 sm:col-span-2">
            <Label>Service</Label>
            <Select
              value={v.serviceId}
              disabled={lockService}
              onValueChange={(serviceId) => {
                const s = catalogue.find((x) => x.id === serviceId);
                setV((x) => ({ ...x, serviceId, trade: tradeForService(serviceId), frequencyPerYear: x.frequencyPerYear ?? s?.frequencyPerYear ?? null }));
              }}
            >
              <SelectTrigger aria-label="Service" className="w-full">
                <SelectValue placeholder={catalogue.length ? "Choose a service" : "Loading services…"} />
              </SelectTrigger>
              <SelectContent>
                {catalogue.map((s) => (
                  <SelectItem key={s.id} value={s.id}>
                    {s.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="grid gap-1.5">
            <Label>Trade</Label>
            <Select value={v.trade} onValueChange={(trade) => setV((x) => ({ ...x, trade }))}>
              <SelectTrigger aria-label="Trade" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {TRADES.map((t) => (
                  <SelectItem key={t} value={t}>
                    {TRADE_LABELS[t]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="grid gap-1.5">
            <Label>For asset (optional)</Label>
            <Select value={v.assetId ?? "none"} onValueChange={(a) => setV((x) => ({ ...x, assetId: a === "none" ? null : a }))}>
              <SelectTrigger aria-label="Asset" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="none">Whole property</SelectItem>
                {assets.map((a) => (
                  <SelectItem key={a.id} value={a.id}>
                    {a.assetType}
                    {a.location ? ` · ${a.location}` : ""}
                    {a.quantity > 1 ? ` (${a.quantity})` : ""}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="scope-qty">Quantity</Label>
            <Input id="scope-qty" type="number" min={1} max={1000} value={v.quantity} onChange={(e) => setV((x) => ({ ...x, quantity: Math.max(1, Number(e.target.value) || 1) }))} />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="scope-freq">Visits a year</Label>
            <Input
              id="scope-freq"
              type="number"
              min={1}
              max={365}
              value={v.frequencyPerYear ?? ""}
              onChange={(e) => setV((x) => ({ ...x, frequencyPerYear: e.target.value === "" ? null : Math.max(1, Number(e.target.value)) }))}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="scope-duration">Duration per visit (minutes)</Label>
            <Input
              id="scope-duration"
              type="number"
              min={5}
              max={1440}
              value={v.durationMinutes ?? ""}
              onChange={(e) => setV((x) => ({ ...x, durationMinutes: e.target.value === "" ? null : Math.max(5, Number(e.target.value)) }))}
            />
          </div>
          {hidePlanning ? null : (
          <div className="grid gap-1.5 sm:col-span-2">
            <Label>Preferred months</Label>
            <div className="flex flex-wrap gap-1.5">
              {MONTHS.map((m, idx) => (
                <label key={m} className="has-[:checked]:border-brand/30 has-[:checked]:bg-brand-50 flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 text-xs">
                  <Checkbox
                    checked={v.preferredMonths.includes(idx + 1)}
                    onCheckedChange={(c) => setV((x) => ({ ...x, preferredMonths: c ? [...x.preferredMonths, idx + 1] : x.preferredMonths.filter((n) => n !== idx + 1) }))}
                  />
                  {m}
                </label>
              ))}
            </div>
          </div>
          )}
          {hidePlanning ? null : (
          <div className="grid gap-1.5 sm:col-span-2">
            <Label>Preferred days</Label>
            <DayPicker value={v.preferredDays} onChange={(preferredDays) => setV((x) => ({ ...x, preferredDays }))} />
          </div>
          )}
          <div className="grid gap-1.5 sm:col-span-2">
            <Label htmlFor="scope-excl">Exclusions (optional)</Label>
            <Textarea id="scope-excl" rows={2} value={v.exclusions ?? ""} onChange={(e) => setV((x) => ({ ...x, exclusions: e.target.value }))} maxLength={2000} />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
            Cancel
          </Button>
          <SubmitButton onClick={() => void save()} pending={busy} pendingLabel="Saving…" disabled={!v.serviceId}>
            {initial ? "Save changes" : "Add to scope"}
          </SubmitButton>
        </DialogFooter>
      </ActionDialogContent>
    </Dialog>
  );
}
