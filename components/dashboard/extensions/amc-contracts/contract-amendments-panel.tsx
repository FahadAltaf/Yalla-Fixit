"use client";

import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { format } from "date-fns";
import {
  ArrowRightLeft,
  Banknote,
  CalendarClock,
  CalendarX2,
  Check,
  CheckCircle2,
  Database,
  FilePen,
  FileText,
  HandCoins,
  History,
  Home,
  Loader2,
  Pencil,
  PauseCircle,
  Plus,
  Save,
  Send,
  Undo2,
  UserRound,
  Wand2,
  X,
} from "lucide-react";
import { toast } from "sonner";

import { SectionCard } from "@/components/dashboard/shared/kaizen";
import { ActionDialogContent, ErrorState, ListSkeleton, SubmitButton, useConfirm } from "@/components/dashboard/shared/kaizen-states";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { Label } from "@/components/ui/label";
import { Money } from "@/components/ui/money";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import DateSelect from "@/components/ui/date-select";
import {
  AMENDMENT_HINTS,
  AMENDMENT_KINDS,
  AMENDMENT_LABELS,
  AMENDMENT_STATUS_LABELS,
  amendmentChecklist,
  amendmentProblem,
  amendmentRequestSchema,
  terminationEffective,
  type AmendmentKind,
  type AmendmentStatus,
  waitsForItsDay,
} from "@/lib/amc/amendments";
import { cn } from "@/lib/utils";
import { amcContractsService, type CustomerRecord, type PropertyRecord } from "@/modules/amc-contracts/amc-contracts-service";
import {
  proposalEditHref,
  renewalsService,
  type AmendmentRecord,
  type AmendmentRequestBody,
} from "@/modules/amc-contracts/renewals-service";

import { FactTile, Field, useActionForm } from "./call-out-shared";
import { amcRefresh } from "@/lib/amc/http-cache";
import { formatContractDate, formatDateTime } from "./contract-status";
import { ChecklistRows } from "./approver-checklist";
import { todayInDubai } from "@/lib/amc/contracts";
import { amcSelfApprovalOn } from "@/lib/amc/workflow";
import { CustomerSearch, PropertySelect } from "./customer-pickers";
import { MOVE_REASON, TerminationImpact, applyPendingMoves, type PendingMoves } from "./termination-impact";
import { RefundBreakdown, type RefundBasis } from "./refund-breakdown";
import { ClientPicker } from "./client-picker";
import { ChosenClientCard, NewClientDialog } from "./enquiries/enquiry-client";
import { visitsService } from "@/modules/amc-contracts/visits-service";
import { addDays } from "@/lib/amc/ppm";
import { useDialog } from "./profile/use-dialog";
import { Tint } from "./renewal-shared";
import { useAmcData, useAmcRefreshing } from "./use-amc-data";
import { formatPhone } from "@/lib/phone/format-phone";

/**
 * A contract's amendments (Phase 13: DEV-417): scope change, property
 * change, hold, resume, transfer, early termination and cancellation.
 * Each is asked for with a reason, decided by an AMC approver who is not
 * the requester, then applied, which is when the contract changes. The
 * server checks every step; the flags here only decide what is offered.
 */

const STATUS_TONE: Record<AmendmentStatus, string> = {
  requested: "bg-warning/10 text-warning",
  approved: "bg-brand-50 text-brand",
  rejected: "bg-danger/10 text-danger",
  applied: "bg-success/10 text-success",
  withdrawn: "bg-mist text-ink-soft",
};

const SCOPE_MODE_LABELS: Record<string, string> = {
  add_services: "A new contract for the extra services",
  replace_contract: "This contract ended and a full new one written",
};

const today = () => format(new Date(), "yyyy-MM-dd");
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

export function AmendmentStatusBadge({ status }: { status: AmendmentStatus }) {
  return <Tint tone={STATUS_TONE[status] ?? "bg-mist text-ink-soft"}>{AMENDMENT_STATUS_LABELS[status] ?? status}</Tint>;
}

export function ContractAmendmentsPanel({
  contractId,
  contractStatus,
  contractNumber,
  propertyLabel,
  contractEnd = null,
  onChanged,
  requestKind = null,
  onRequestShown,
}: {
  contractId: string;
  contractStatus: string;
  contractNumber: string;
  propertyLabel: string;
  /** The contract's end date: an early termination never goes past it (29 Nov 2026). */
  contractEnd?: string | null;
  /** The contract itself may have moved (status, property, client). */
  onChanged: () => void;
  /** DEV-417: End contract on the header asks for this amendment; its request opens on it. */
  requestKind?: AmendmentKind | null;
  onRequestShown?: () => void;
}) {
  const router = useRouter();
  const { data, error, loading, reload, reloading } = useAmcData(() => renewalsService.amendments(contractId), `amendments:${contractId}`);
  const requesting = useDialog<true>();
  const approving = useDialog<AmendmentRecord>();
  const changing = useDialog<AmendmentRecord>();
  const { ask, dialog: actionDialog } = useActionForm();
  const { confirm, dialog: confirmDialog } = useConfirm();

  const amendments = data?.amendments ?? [];
  const canRequest = Boolean(data?.canRequest && data.migrated);
  const [askedKind, setAskedKind] = useState<AmendmentKind | null>(null);
  useEffect(() => {
    if (!requestKind || !canRequest) return;
    setAskedKind(requestKind);
    requesting.show(true);
    onRequestShown?.();
    // The header's ask, once the panel can take it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestKind, canRequest]);

  /*
    After a change (30 Nov 2026, the user: "I changed it, the schedule did
    not change and the values took time, so it was confusing"): every AMC
    loader on the page reads again (schedule, payments, allowances, the
    header), and the card says it is updating until they are in.
  */
  const refreshing = useAmcRefreshing();
  const [updating, setUpdating] = useState(false);
  const afterChange = () => {
    setUpdating(true);
    amcRefresh(() => {
      reload();
      onChanged();
    });
  };
  const showUpdating = updating && (refreshing || reloading);

  const reject = (a: AmendmentRecord) =>
    ask({
      title: `Reject the ${AMENDMENT_LABELS[a.kind].toLowerCase()}`,
      description: "The requester is told, with your reason. The contract does not change.",
      fields: [{ key: "comment", label: "Why it is rejected", type: "textarea", minLength: 3 }],
      confirmText: "Reject",
      pendingLabel: "Rejecting…",
      variant: "destructive",
      icon: <X className="size-4" />,
      submit: async ({ comment }) => {
        await renewalsService.amendmentAction(contractId, a.id, { action: "reject", comment });
        toast.success("Amendment rejected");
        reload();
      },
    });

  const withdraw = async (a: AmendmentRecord) => {
    const done = await confirm({
      title: `Withdraw the ${AMENDMENT_LABELS[a.kind].toLowerCase()}?`,
      description: "The request is closed and nothing changes on the contract. A new one can be asked for later.",
      confirmText: "Withdraw",
      action: () => renewalsService.amendmentAction(contractId, a.id, { action: "withdraw" }),
    });
    if (done) {
      toast.success("Amendment withdrawn");
      reload();
    }
  };

  /* 30 Nov 2026 (the user): an applied early termination taken back before its day. */
  const undo = (a: AmendmentRecord) =>
    ask({
      title: "Undo the early termination?",
      description: `The contract runs to its end date${contractEnd ? ` (${formatContractDate(contractEnd)})` : ""} again: the visits it called off are planned again, the instalments it waived are owed again and the allowances go back to the full term. To end it on another date, undo it and ask for the termination again.`,
      fields: [{ key: "comment", label: "Why", type: "textarea", minLength: 3, maxLength: 1000, placeholder: "The client decided to stay" }],
      confirmText: "Undo termination",
      icon: <Undo2 className="size-4" />,
      submit: async ({ comment }) => {
        await renewalsService.amendmentAction(contractId, a.id, { action: "undo", comment });
        toast.success("Early termination undone. The contract runs to its end date.");
        afterChange();
      },
    });

  const apply = async (a: AmendmentRecord) => {
    const result: { submissionId?: string } = {};
    const destructive = a.kind === "early_termination" || a.kind === "cancellation";
    const done = await confirm({
      title: `Apply the ${AMENDMENT_LABELS[a.kind].toLowerCase()}?`,
      description: applyDescription(a, propertyLabel),
      confirmText: "Apply",
      variant: destructive ? "destructive" : "default",
      action: async () => {
        const r = await renewalsService.amendmentAction(contractId, a.id, { action: "apply" });
        result.submissionId = r.submissionId;
      },
    });
    if (!done) return;
    if (result.submissionId) {
      const id = result.submissionId;
      toast.success("Applied. The new proposal is a draft in AMC proposals.", {
        action: { label: "Open proposal", onClick: () => router.push(proposalEditHref(id)) },
      });
    } else {
      toast.success("Amendment applied");
    }
    afterChange();
  };

  return (
    <SectionCard
      title="Amendments"
      icon={<FilePen />}
      description="Edge cases that need approval: each is asked for with a reason, approved by an AMC approver (an approver may approve and apply their own in one step), then applied."
      bodyClassName="px-5 pb-5 space-y-4"
      action={
        canRequest ? (
          <Button size="sm" onClick={() => requesting.show(true)}>
            <Plus className="size-4" />
            Request an amendment
          </Button>
        ) : null
      }
    >
      {showUpdating ? (
        <div role="status" className="bg-brand-50 text-brand border-brand/20 flex items-center gap-2 rounded-lg border px-3 py-2 text-sm">
          <Loader2 className="size-4 animate-spin" />
          Updating the contract: the schedule, payments and allowances are read again…
        </div>
      ) : null}
      {data && !data.migrated ? (
        <Alert variant="warning">
          <Database className="text-warning" />
          <AlertTitle>Amendments are not set up on this database yet</AlertTitle>
          <AlertDescription>They need migration 20261012140000. Ask an admin to apply it.</AlertDescription>
        </Alert>
      ) : error ? (
        <ErrorState title="Could not load the amendments" message={error} onRetry={reload} />
      ) : loading ? (
        <ListSkeleton rows={3} />
      ) : amendments.length === 0 ? (
        <EmptyState
          icon={<FilePen />}
          title="No amendments"
          description="A scope or property change, a hold or resume, a transfer, an early termination or a cancellation is asked for here and approved before the contract changes."
        />
      ) : (
        <ul className={cn("grid gap-3 transition-opacity", showUpdating && "pointer-events-none opacity-60")} aria-busy={showUpdating}>
          {amendments.map((a) => (
            <AmendmentItem
              key={a.id}
              amendment={a}
              propertyLabel={propertyLabel}
              contractStatus={contractStatus}
              contractEnd={contractEnd}
              userId={data?.userId ?? ""}
              canApprove={Boolean(data?.canApprove)}
              canOperate={Boolean(data?.canRequest)}
              onApprove={() => approving.show(a)}
              onReject={() => reject(a)}
              onApply={() => void apply(a)}
              onWithdraw={() => void withdraw(a)}
              onUndo={() => undo(a)}
              onChange={() => changing.show(a)}
            />
          ))}
        </ul>
      )}

      <RequestAmendmentDialog
        key={`request-${requesting.key}`}
        open={requesting.open}
        onOpenChange={(open) => {
          if (!open) setAskedKind(null);
          requesting.onOpenChange(open);
        }}
        initialKind={askedKind}
        contractId={contractId}
        contractStatus={contractStatus}
        contractNumber={contractNumber}
        contractEnd={contractEnd}
        canApprove={Boolean(data?.canApprove)}
        refundBasis={data?.refundBasis ?? null}
        /* The contract too (27 Nov 2026): approved and applied in one step, a hold left the header on "Not started" until a reload. */
        onRequested={afterChange}
      />
      <ApproveAmendmentDialog
        key={`approve-${approving.key}`}
        open={approving.open}
        onOpenChange={approving.onOpenChange}
        contractId={contractId}
        amendment={approving.target}
        refundBasis={data?.refundBasis ?? null}
        onApproved={reload}
      />
      <ChangeTerminationDialog
        key={`change-${changing.key}`}
        open={changing.open}
        onOpenChange={changing.onOpenChange}
        contractId={contractId}
        contractEnd={contractEnd ?? null}
        amendment={changing.target}
        refundBasis={data?.refundBasis ?? null}
        onChanged={afterChange}
      />
      {actionDialog}
      {confirmDialog}
    </SectionCard>
  );
}

/* ------------------------------------------------------------------ */
/* One amendment                                                       */
/* ------------------------------------------------------------------ */

function AmendmentItem({
  amendment: a,
  propertyLabel,
  contractStatus,
  contractEnd,
  userId,
  canApprove,
  canOperate,
  onApprove,
  onReject,
  onApply,
  onWithdraw,
  onUndo,
  onChange,
}: {
  amendment: AmendmentRecord;
  propertyLabel: string;
  contractStatus: string;
  contractEnd: string | null;
  userId: string;
  canApprove: boolean;
  canOperate: boolean;
  onApprove: () => void;
  onReject: () => void;
  onApply: () => void;
  onWithdraw: () => void;
  onUndo: () => void;
  onChange: () => void;
}) {
  const own = Boolean(a.requestedBy) && a.requestedBy === userId;
  /* Before its day only: once the contract has ended it stays ended (30 Nov 2026). */
  const undone = (a.details?.undone ?? null) as { byName?: string | null; at?: string; reason?: string } | null;
  const changes = (Array.isArray(a.details?.changes) ? a.details.changes : []) as TerminationChange[];
  const events: Array<{ icon: ReactNode; title: string; what?: string | null; who?: string | null; at: string; note?: string | null }> = [
    { icon: <Send />, title: "Requested", who: a.requestedByName, at: a.requestedAt },
    ...(a.decidedAt
      ? [{ icon: a.status === "rejected" ? <X /> : <CheckCircle2 />, title: a.status === "rejected" ? "Rejected" : "Approved", who: a.decidedByName, at: a.decidedAt, note: a.decisionComment }]
      : []),
    ...(a.appliedAt ? [{ icon: <Wand2 />, title: "Applied", at: a.appliedAt }] : []),
    ...changes.map((c) => ({ icon: <Pencil />, title: "Changed", what: describeChange(c), who: c.byName ?? null, at: c.at, note: c.why ?? null })),
    ...(undone?.at ? [{ icon: <Undo2 />, title: "Undone", who: undone.byName ?? null, at: undone.at, note: undone.reason ?? null }] : []),
  ];
  const canUndo =
    a.kind === "early_termination" && a.status === "applied" && canApprove && contractStatus !== "terminated" && Boolean(a.effectiveOn) && String(a.effectiveOn) > todayInDubai();
  /* Their own request too with the local testing switch (24 Nov 2026), as proposals; never on live. */
  const canDecide = a.status === "requested" && canApprove && (!own || amcSelfApprovalOn());
  /* A dated change for a later day is applied on that day by itself (30 Nov 2026). */
  const waiting = a.status === "approved" && waitsForItsDay(a.kind, a.effectiveOn, todayInDubai());
  const canApply = a.status === "approved" && !waiting && (canOperate || canApprove);
  const canWithdraw = (a.status === "requested" || a.status === "approved") && (own || canApprove);

  return (
    <li className="bg-card overflow-hidden rounded-xl border">
      <div className="flex flex-wrap items-start justify-between gap-3 px-4 pt-4">
        <div className="flex min-w-0 items-start gap-3">
          <span className="bg-brand-50 text-brand border-brand/20 flex size-10 shrink-0 items-center justify-center rounded-lg border [&_svg]:size-5">
            {KIND_ICONS[a.kind] ?? <FilePen />}
          </span>
          <div className="grid min-w-0 gap-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold">{AMENDMENT_LABELS[a.kind] ?? a.kind}</span>
              {undone?.at ? (
                <Tint tone="bg-mist text-ink-soft">Undone</Tint>
              ) : waiting ? (
                <Tint tone="bg-brand-50 text-brand">Scheduled</Tint>
              ) : (
                <AmendmentStatusBadge status={a.status} />
              )}
            </div>
            {a.effectiveOn ? (
              <span className="text-muted-foreground text-xs">
                {a.kind === "early_termination" ? (undone?.at ? "Was to take effect" : "Takes effect") : "Effective"} {formatContractDate(a.effectiveOn)}
              </span>
            ) : null}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canDecide ? (
            <>
              <Button size="sm" variant="outline" onClick={onReject}>
                <X className="size-4" />
                Reject
              </Button>
              <Button size="sm" onClick={onApprove}>
                <Check className="size-4" />
                Approve
              </Button>
            </>
          ) : null}
          {canApply ? (
            <Button size="sm" onClick={onApply}>
              <Wand2 className="size-4" />
              Apply
            </Button>
          ) : null}
          {canUndo ? (
            <Button size="sm" variant="outline" onClick={onChange}>
              <Pencil className="size-4" />
              Change
            </Button>
          ) : null}
          {canUndo ? (
            <Button size="sm" variant="outline" onClick={onUndo}>
              <Undo2 className="size-4" />
              Undo termination
            </Button>
          ) : null}
          {canWithdraw ? (
            <Button size="sm" variant="ghost" onClick={onWithdraw}>
              <Undo2 className="size-4" />
              Withdraw
            </Button>
          ) : null}
        </div>
      </div>

      <div className="grid gap-4 p-4">
        <div className="bg-muted/30 grid gap-1 rounded-lg border px-3 py-2.5">
          <span className="text-muted-foreground text-xs font-semibold tracking-wide uppercase">Reason</span>
          <p className="text-sm whitespace-pre-wrap">{a.reason}</p>
        </div>

        {waiting && a.effectiveOn ? (
          <div className="bg-brand-50 text-brand border-brand/20 flex items-center gap-2 rounded-lg border px-3 py-2 text-sm">
            <CalendarClock className="size-4 shrink-0" />
            Approved. It takes effect on {formatContractDate(a.effectiveOn)} and is applied automatically that day.
          </div>
        ) : null}

        <AmendmentDetails amendment={a} propertyLabel={propertyLabel} />

        {a.kind === "property_change" && typeof a.details?.overlapWarning === "string" && a.details.overlapWarning ? (
          <Alert variant="warning">
            <CalendarX2 className="text-warning" />
            <AlertTitle>Another contract on the new property</AlertTitle>
            <AlertDescription>{String(a.details.overlapWarning)}</AlertDescription>
          </Alert>
        ) : null}

        {/* What the approver checks (23 Nov 2026), while it waits for a decision. */}
        {a.status === "requested" ? (
          <ChecklistRows
            title={canDecide ? "What to check before approving" : "What the approver checks"}
            rows={amendmentChecklist(a, { contractStatus, viewerId: userId, today: todayInDubai(), propertyLabel, contractEnd })}
          />
        ) : null}

        {a.status === "requested" ? (
          <p className="text-muted-foreground text-xs">
            {a.deciders?.length
              ? `Waiting for ${a.deciders.join(", ")} to approve or reject it.`
              : "Nobody can approve it yet: name an approver in AMC Settings or AMC Configuration."}
            {own ? (amcSelfApprovalOn() ? (canDecide ? " You asked for it, and as an approver you may decide it yourself." : "") : " You asked for it, so someone else decides.") : ""}
          </p>
        ) : null}
      </div>

      {/* Its history as Activity reads (30 Nov 2026): each step with who, when and what it changed. */}
      <ol className="bg-muted/20 grid gap-2.5 border-t px-4 py-3">
        {events.map((e, i) => (
          <li key={`${e.title}-${e.at}-${i}`} className="flex items-start gap-2.5 text-xs">
            <span className="bg-background text-muted-foreground flex size-6 shrink-0 items-center justify-center rounded-full border [&_svg]:size-3.5">{e.icon}</span>
            <div className="min-w-0 pt-1 leading-snug">
              <span className="text-foreground font-medium">{e.title}</span>
              {e.what ? <span className="text-foreground"> · {e.what}</span> : null}
              {e.who ? <span className="text-muted-foreground"> by {e.who}</span> : null}
              <span className="text-muted-foreground"> · {formatDateTime(e.at)}</span>
              {e.note ? <span className="text-muted-foreground block">&ldquo;{e.note}&rdquo;</span> : null}
            </div>
          </li>
        ))}
      </ol>
    </li>
  );
}

interface TerminationChange {
  at: string;
  byName?: string | null;
  why?: string;
  from?: { noticeOn?: string | null; effectiveOn?: string | null; validReason?: boolean; reason?: string };
  to?: { noticeOn?: string | null; effectiveOn?: string | null; validReason?: boolean; reason?: string };
}

/** What a Change did, in words: "end 30/12/2026 → 31/01/2027, refund accepted". */
function describeChange(c: TerminationChange): string | null {
  const from = c.from ?? {};
  const to = c.to ?? {};
  const parts: string[] = [];
  if (from.effectiveOn !== to.effectiveOn && to.effectiveOn) parts.push(`end ${formatContractDate(from.effectiveOn ?? null)} → ${formatContractDate(to.effectiveOn)}`);
  if (from.noticeOn !== to.noticeOn && to.noticeOn) parts.push(`notice ${formatContractDate(from.noticeOn ?? null)} → ${formatContractDate(to.noticeOn)}`);
  if (Boolean(from.validReason) !== Boolean(to.validReason)) parts.push(to.validReason ? "reason accepted, refund given" : "reason not accepted, no refund");
  if ((from.reason ?? "").trim() !== (to.reason ?? "").trim()) parts.push("reason reworded");
  return parts.length ? parts.join(", ") : null;
}

/** Under a dated change's date field (30 Nov 2026). */
const DATED_HINT = "Today or earlier: applied at once. A later day: approved now and applied automatically that day.";

/** What Zoho FSM said when the change was applied (30 Nov 2026). */
function fsmTile(fsm: unknown): { label: string; value: string; sub?: string; warn: boolean } | null {
  if (!fsm || typeof fsm !== "object") return null;
  const f = fsm as { ok?: boolean; state?: string; message?: string | null };
  if (f.ok) return { label: "Zoho FSM", value: f.state === "created" ? "Client created" : f.state === "linked" ? "Client linked" : "Up to date", warn: false };
  if (f.state === "off") return { label: "Zoho FSM", value: "Not sent", sub: "FSM is not taking changes from the portal here", warn: true };
  return { label: "Zoho FSM", value: "Not updated", sub: f.message ?? undefined, warn: true };
}

const KIND_ICONS: Partial<Record<AmendmentKind, ReactNode>> = {
  scope_change: <FileText />,
  property_change: <Home />,
  hold: <PauseCircle />,
  resume: <History />,
  transfer: <ArrowRightLeft />,
  early_termination: <CalendarX2 />,
  cancellation: <X />,
};

/** The key facts of a request, by kind. */
function AmendmentDetails({ amendment: a, propertyLabel }: { amendment: AmendmentRecord; propertyLabel: string }) {
  const d = a.details ?? {};
  /* Tiles (30 Nov 2026, the user: "make the card design more perfect"), as the visit and call out pages read. */
  const facts: Array<{ label: string; value: ReactNode; icon: ReactNode; sub?: ReactNode }> = [];
  switch (a.kind) {
    case "scope_change": {
      facts.push({ label: "Change", icon: <FileText />, value: SCOPE_MODE_LABELS[String(d.mode)] ?? String(d.mode ?? "—") });
      /* Replaced only once the new contract is activated (30 Nov 2026). */
      if (d.replacement === "pending") facts.push({ label: "This contract", icon: <CalendarClock />, value: "Runs on", sub: "Ends on the day the new contract starts, once it is activated" });
      if (d.replacement === "done") {
        const endedOn = str(d.endedOn);
        facts.push({
          label: "This contract",
          icon: <CalendarX2 />,
          value: `${endedOn && endedOn > todayInDubai() ? "Ends" : "Ended"} ${formatContractDate(endedOn)}`,
          sub: str(d.replacedBy) ? `Replaced by ${str(d.replacedBy)}` : undefined,
        });
      }
      if (a.resultSubmissionId) {
        facts.push({
          label: "New proposal",
          icon: <FileText />,
          value: (
            <Link className="text-brand hover:underline" href={proposalEditHref(a.resultSubmissionId)}>
              Open the proposal
            </Link>
          ),
        });
      }
      break;
    }
    case "property_change": {
      const from = str(d.from) ?? (a.status === "applied" ? null : propertyLabel);
      facts.push({ label: "From", icon: <Home />, value: from ?? "—" });
      facts.push({ label: "To", icon: <Home />, value: str(d.to) ?? str(d.propertyLabel) ?? "—" });
      const fsm = fsmTile(d.fsm);
      if (fsm) facts.push({ label: fsm.label, icon: <Database />, value: fsm.value, sub: fsm.sub });
      break;
    }
    case "hold":
      facts.push({
        label: "Until",
        icon: <PauseCircle />,
        value: str(d.until) ? formatContractDate(str(d.until)) : "Until resumed",
        sub: str(d.resumedAt) ? `Resumed by itself on ${formatDateTime(str(d.resumedAt))}` : str(d.until) ? "Resumes by itself that day" : undefined,
      });
      if (str(d.heldFrom)) facts.push({ label: "Held from", icon: <CalendarClock />, value: formatContractDate(str(d.heldFrom)) });
      break;
    case "resume":
      /*
        Only visits whose service window ran out while on hold are planned
        again (30 Nov 2026, the user asked why it said 0): the rest keep their
        dates, so 0 means nothing had to move.
      */
      if (num(d.replanned) !== null) {
        const n = num(d.replanned) ?? 0;
        facts.push({
          label: "Visits given new dates",
          icon: <CalendarClock />,
          value: n ? `${n} ${n === 1 ? "visit" : "visits"}` : "None needed",
          sub: n ? "Their window ran out while on hold; planned from the day after resuming" : "No visit's window ran out while on hold: every visit kept its date",
        });
      }
      break;
    case "transfer": {
      const to = (d.to ?? {}) as Record<string, unknown>;
      const name = str(to.customerName) ?? (typeof d.to === "string" ? d.to : null);
      facts.push({ label: "To", icon: <UserRound />, value: name ?? "—", sub: str(to.role) ?? undefined });
      const contact = [str(to.customerEmail), formatPhone(str(to.customerPhone))].filter(Boolean).join(" · ");
      if (contact) facts.push({ label: "Contact", icon: <UserRound />, value: contact });
      if (str(d.from)) facts.push({ label: "From", icon: <ArrowRightLeft />, value: str(d.from) });
      const fsm = fsmTile(d.fsm);
      if (fsm) facts.push({ label: fsm.label, icon: <Database />, value: fsm.value, sub: fsm.sub });
      break;
    }
    case "early_termination": {
      const effective = str(d.effectiveOn) ?? a.effectiveOn;
      facts.push({ label: "Notice given", icon: <CalendarClock />, value: formatContractDate(str(d.noticeOn)), sub: "30 days' notice from this day" });
      facts.push({
        label: "Takes effect",
        icon: <CalendarX2 />,
        value: formatContractDate(effective),
        sub: effective ? `Visits up to ${formatContractDate(addDays(effective, -1))}` : undefined,
      });
      if (num(d.received) !== null) facts.push({ label: "Received so far", icon: <Banknote />, value: <Money value={num(d.received)} />, sub: "When it was applied" });
      if (a.status === "applied" && num(d.refund) !== null) {
        facts.push({ label: "Refund", icon: <HandCoins />, value: <Money value={num(d.refund)} />, sub: d.validReason === true ? "Reason accepted" : "Reason not accepted: none" });
      } else if (typeof d.validReason === "boolean") {
        facts.push({
          label: "Refund",
          icon: <HandCoins />,
          value: d.validReason ? <Money value={num(d.refundIfValid)} /> : "None",
          sub: d.validReason ? "Reason accepted" : "Reason not accepted",
        });
      } else if (num(d.refundIfValid) !== null) {
        facts.push({ label: "Refund", icon: <HandCoins />, value: <Money value={num(d.refundIfValid)} />, sub: "If the reason is accepted" });
      }
      break;
    }
    case "cancellation":
      break;
  }
  if (!facts.length) return null;
  return (
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
      {facts.map((f) => (
        <FactTile key={f.label} icon={f.icon} label={f.label} value={f.value} sub={f.sub} />
      ))}
    </div>
  );
}

function applyDescription(a: AmendmentRecord, propertyLabel: string): string {
  const d = a.details ?? {};
  const on = a.effectiveOn ? formatContractDate(a.effectiveOn) : "today";
  switch (a.kind) {
    case "scope_change":
      return d.mode === "replace_contract"
        ? `A full new draft proposal is made from ${on} with today's services. It goes through the usual approval, signature and activation; this contract runs on until then and ends on the day the new one starts (no refund). If the new proposal is never activated, this contract does not end.`
        : "A new draft proposal is made with the same client and property for the extra services. It goes through the usual approval and signature; this contract does not change.";
    case "property_change":
      return `The contract moves from ${propertyLabel || "its current property"} to ${str(d.propertyLabel) ?? "the new property"}.`;
    case "hold":
      return "The contract goes on hold: no visits are offered, confirmed or chased until it is resumed.";
    case "resume":
      return "The contract becomes active again. Visits whose window passed during the hold are planned again from tomorrow.";
    case "transfer": {
      const to = (d.to ?? {}) as Record<string, unknown>;
      return `The contract's client becomes ${str(to.customerName) ?? "the new party"}${str(to.role) ? ` (${str(to.role)})` : ""}.`;
    }
    case "early_termination": {
      const refund = d.validReason === true ? `with a refund for the unused part of the contract (worked out again when applied, about AED ${num(d.refundIfValid) ?? 0})` : "with no refund";
      return `Termination takes effect on ${on}, ${refund}. If that date has come the contract is terminated now and its remaining visits are cancelled; otherwise the daily job does it on the date.`;
    }
    case "cancellation":
      return "The contract is cancelled and all its visits are called off. This cannot be undone.";
  }
}

/* ------------------------------------------------------------------ */
/* Approve                                                             */
/* ------------------------------------------------------------------ */

function ApproveAmendmentDialog({
  open,
  onOpenChange,
  contractId,
  amendment,
  refundBasis,
  onApproved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  contractId: string;
  amendment: AmendmentRecord | null;
  refundBasis: RefundBasis | null;
  onApproved: () => void;
}) {
  const [comment, setComment] = useState("");
  const [validReason, setValidReason] = useState(false);
  const [busy, setBusy] = useState(false);
  const base = useId();
  const termination = amendment?.kind === "early_termination";
  const refundIfValid = num(amendment?.details?.refundIfValid);

  const submit = async () => {
    if (!amendment) return;
    setBusy(true);
    try {
      await renewalsService.amendmentAction(contractId, amendment.id, {
        action: "approve",
        comment: comment.trim() || null,
        ...(termination ? { validReason } : {}),
      });
      toast.success(
        amendment && waitsForItsDay(amendment.kind, amendment.effectiveOn, todayInDubai())
          ? `Approved. It takes effect on ${formatContractDate(amendment.effectiveOn)} and is applied automatically that day.`
          : "Approved. It can be applied now.",
      );
      onOpenChange(false);
      onApproved();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not approve the amendment.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <ActionDialogContent busy={busy} className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Approve the {amendment ? AMENDMENT_LABELS[amendment.kind].toLowerCase() : "amendment"}</DialogTitle>
          <DialogDescription>Approving does not change the contract yet: it changes when the amendment is applied.</DialogDescription>
        </DialogHeader>
        <div className="grid gap-4 py-1">
          {amendment ? <p className="bg-muted/40 rounded-md px-3 py-2 text-sm whitespace-pre-wrap">{amendment.reason}</p> : null}
          {termination ? (
            <div className="grid gap-2">
              <label className="flex items-start gap-3 rounded-lg border p-3 text-sm">
                <Checkbox checked={validReason} onCheckedChange={(v) => setValidReason(v === true)} className="mt-0.5" aria-label="The reason is accepted" />
                <span>The reason is accepted (refund for the unused part)</span>
              </label>
              {refundBasis && amendment?.effectiveOn ? (
                validReason ? (
                  <RefundBreakdown basis={refundBasis} effectiveOn={amendment.effectiveOn} accepted />
                ) : (
                  <p className="text-muted-foreground text-xs">No refund: without a valid reason the contract gives none. Tick it to see how the refund is worked out.</p>
                )
              ) : (
                <p className="text-muted-foreground text-xs">
                  {validReason ? (
                    <span className="inline-flex flex-wrap items-center gap-1">
                      Refund: <Money value={refundIfValid ?? 0} className="text-foreground font-medium" /> (what was received beyond the days served; worked out again when applied).
                    </span>
                  ) : (
                    "No refund: without a valid reason the contract gives none."
                  )}
                </p>
              )}
            </div>
          ) : null}
          <Field id={`${base}-comment`} label="Comment (optional)">
            <Textarea id={`${base}-comment`} rows={3} maxLength={1000} value={comment} onChange={(e) => setComment(e.target.value)} />
          </Field>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
            Cancel
          </Button>
          <SubmitButton onClick={() => void submit()} pending={busy} pendingLabel="Approving…" disabled={!amendment} icon={<Check className="size-4" />}>
            Approve
          </SubmitButton>
        </DialogFooter>
      </ActionDialogContent>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ */
/* Change an applied early termination (30 Nov 2026)                    */
/* ------------------------------------------------------------------ */

/**
 * The user: "add a button to change the end date and the other values of a
 * termination". Before it takes effect an approver changes the notice date,
 * the end date, whether the reason is accepted (the refund) and the reason.
 * The contract is put back as before the termination and ended again with
 * the new values, so visits, instalments and allowances follow the new date.
 */
function ChangeTerminationDialog({
  open,
  onOpenChange,
  contractId,
  contractEnd,
  amendment,
  refundBasis,
  onChanged,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  contractId: string;
  contractEnd: string | null;
  amendment: AmendmentRecord | null;
  refundBasis: RefundBasis | null;
  onChanged: () => void;
}) {
  const d = amendment?.details ?? {};
  const [noticeOn, setNoticeOn] = useState(str(d.noticeOn) ?? todayInDubai());
  const [endOn, setEndOn] = useState(amendment?.effectiveOn ?? "");
  const [validReason, setValidReason] = useState(d.validReason === true);
  const [reason, setReason] = useState(amendment?.reason ?? "");
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  /* Visits to move earlier: made only when this is saved (30 Nov 2026, the user). */
  const [moves, setMoves] = useState<PendingMoves>({});
  const { confirm, dialog: leadTimeDialog } = useConfirm();
  const base = useId();

  const isDay = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v);
  const earliestEnd = isDay(noticeOn) ? terminationEffective(noticeOn, null, 30, contractEnd) : null;
  const takesEffect = isDay(noticeOn) ? terminationEffective(noticeOn, isDay(endOn) ? endOn : null, 30, contractEnd) : null;
  const today = todayInDubai();
  const endNotUsed =
    isDay(endOn) && earliestEnd && endOn < earliestEnd ? `${formatContractDate(endOn)} is earlier than the 30 days' notice allows, so it ends on ${formatContractDate(earliestEnd)}.` : null;
  /* The termination itself changes only when one of its values does; moving visits alone needs no reason. */
  const valuesChanged =
    Boolean(amendment) &&
    (noticeOn !== (str(d.noticeOn) ?? "") || takesEffect !== amendment?.effectiveOn || validReason !== (d.validReason === true) || reason.trim() !== (amendment?.reason ?? "").trim());
  const moveLimit = takesEffect && amendment?.effectiveOn ? addDays(takesEffect < amendment.effectiveOn ? takesEffect : amendment.effectiveOn, -1) : null;
  const validMoves = Object.fromEntries(Object.entries(moves).filter(([, day]) => moveLimit !== null && day <= moveLimit && day >= today));
  const moveCount = Object.keys(validMoves).length;
  const valid = isDay(noticeOn) && reason.trim().length >= 3 && (valuesChanged ? comment.trim().length >= 3 : moveCount > 0);

  const submit = async () => {
    if (!amendment || !valid) return;
    setBusy(true);
    let changed = false;
    try {
      if (valuesChanged) {
        await renewalsService.amendmentAction(contractId, amendment.id, {
          action: "change_termination",
          noticeOn,
          effectiveOn: isDay(endOn) ? endOn : null,
          validReason,
          reason: reason.trim(),
          comment: comment.trim(),
        });
        changed = true;
      }
      /* Then the visits, now that the dates stand: each to its noted day. */
      const moved = await applyPendingMoves(
        validMoves,
        (visitId, date, insideLeadTime) => renewalsService.amendmentAction(contractId, amendment.id, { action: "move_visit", visitId, date, ...(insideLeadTime ? { insideLeadTime: true } : {}) }),
        (message) => confirm({ title: "Book inside the access notice?", description: message, confirmText: "Move anyway" }),
      );
      const what = [
        changed ? (takesEffect && takesEffect <= today ? "Termination changed. The contract has ended" : `Termination changed. The contract ends ${takesEffect ? formatContractDate(takesEffect) : "on the new date"}`) : null,
        moved ? `${moved} ${moved === 1 ? "visit" : "visits"} moved earlier` : null,
      ].filter(Boolean);
      toast.success(`${what.join(". ")}.`);
      onOpenChange(false);
      onChanged();
    } catch (e) {
      const message = e instanceof Error ? e.message : "Could not change the termination.";
      toast.error(changed ? `The termination was changed, but a visit was not moved: ${message}` : message);
      if (changed) {
        onOpenChange(false);
        onChanged();
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <ActionDialogContent busy={busy} className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Change the early termination</DialogTitle>
          <DialogDescription>
            The contract is ended again with these values: the visits, instalments and allowances follow the new date, and the refund is worked out again.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-4 py-1">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field id={`${base}-notice`} label="Notice given on">
              <DateSelect id={`${base}-notice`} value={noticeOn} onChange={setNoticeOn} max={contractEnd ?? undefined} />
            </Field>
            <Field
              id={`${base}-end`}
              label="End on (optional)"
              hint={earliestEnd ? `From ${formatContractDate(earliestEnd)}${contractEnd ? ` to ${formatContractDate(contractEnd)}` : ""}: at least 30 days after the notice.` : undefined}
            >
              <DateSelect id={`${base}-end`} value={endOn} onChange={setEndOn} min={earliestEnd ?? undefined} max={contractEnd ?? undefined} />
            </Field>
          </div>
          {takesEffect ? (
            <p className="bg-muted/40 rounded-md px-3 py-2 text-sm">
              Takes effect on <span className="font-medium tabular-nums">{formatContractDate(takesEffect)}</span>
              {amendment?.effectiveOn && amendment.effectiveOn !== takesEffect ? <span className="text-muted-foreground"> (was {formatContractDate(amendment.effectiveOn)})</span> : null}.
              {endNotUsed ? <span className="text-warning block">{endNotUsed}</span> : null}
              {takesEffect <= today ? <span className="text-danger block">That is today or earlier: the contract ends now and this can no longer be undone.</span> : null}
            </p>
          ) : null}
          <TerminationImpact contractId={contractId} effectiveOn={takesEffect} appliedOn={amendment?.effectiveOn ?? null} canMove allowCalledOff pending={moves} onPendingChange={setMoves} />
          <label className="flex items-start gap-3 rounded-lg border p-3 text-sm">
            <Checkbox checked={validReason} onCheckedChange={(v) => setValidReason(v === true)} className="mt-0.5" aria-label="The reason is accepted" />
            <span>
              The reason is accepted (refund for the unused part)
              <span className="text-muted-foreground block text-xs">Without it the contract gives no refund.</span>
            </span>
          </label>
          <RefundBreakdown basis={refundBasis} effectiveOn={takesEffect} accepted={validReason} />
          <Field id={`${base}-reason`} label="Reason for the termination">
            <Textarea id={`${base}-reason`} rows={3} maxLength={1000} value={reason} onChange={(e) => setReason(e.target.value)} />
          </Field>
          <Field
            id={`${base}-comment`}
            label={valuesChanged ? "Why it is changed" : "Why it is changed (only when the termination changes)"}
            hint={valuesChanged ? undefined : "Moving visits alone needs no reason."}
          >
            <Textarea id={`${base}-comment`} rows={2} maxLength={1000} value={comment} onChange={(e) => setComment(e.target.value)} placeholder="The client asked to stay until the end of January" />
          </Field>
        </div>
        {leadTimeDialog}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
            Cancel
          </Button>
          <SubmitButton onClick={() => void submit()} pending={busy} pendingLabel="Saving…" disabled={!amendment || !valid} icon={<Save className="size-4" />}>
            Save changes
          </SubmitButton>
        </DialogFooter>
      </ActionDialogContent>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ */
/* Request                                                             */
/* ------------------------------------------------------------------ */

interface RequestForm {
  reason: string;
  effectiveOn: string;
  mode: "add_services" | "replace_contract";
  propertyId: string | null;
  until: string;
  noticeOn: string;
  terminationOn: string;
  partyName: string;
  partyEmail: string;
  partyPhone: string;
  partyRole: "owner" | "tenant";
  clientId: string | null;
}

function bodyFor(kind: AmendmentKind, f: RequestForm): AmendmentRequestBody {
  const reason = f.reason.trim();
  switch (kind) {
    case "scope_change":
      return { kind, reason, mode: f.mode, effectiveOn: f.effectiveOn };
    case "property_change":
      return { kind, reason, propertyId: f.propertyId ?? "", effectiveOn: f.effectiveOn };
    case "hold":
      return { kind, reason, effectiveOn: f.effectiveOn, until: f.until || null };
    case "resume":
      return { kind, reason, effectiveOn: f.effectiveOn };
    case "transfer":
      return {
        kind,
        reason,
        effectiveOn: f.effectiveOn,
        to: { customerName: f.partyName.trim(), customerEmail: f.partyEmail.trim() || null, customerPhone: f.partyPhone.trim() || null, role: f.partyRole },
        clientId: f.clientId ?? "",
      };
    case "early_termination":
      return { kind, reason, noticeOn: f.noticeOn, effectiveOn: f.terminationOn || null };
    case "cancellation":
      return { kind, reason };
  }
}

function RequestAmendmentDialog({
  open,
  onOpenChange,
  initialKind = null,
  contractId,
  contractStatus,
  contractNumber,
  contractEnd,
  canApprove,
  refundBasis,
  onRequested,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The kind asked for from End contract (DEV-417), when it is allowed now. */
  initialKind?: AmendmentKind | null;
  contractId: string;
  contractStatus: string;
  contractNumber: string;
  contractEnd: string | null;
  /** An AMC approver: may approve and apply it in one step (DEV-417, 26 Nov 2026). */
  canApprove: boolean;
  refundBasis: RefundBasis | null;
  onRequested: () => void;
}) {
  const base = useId();
  const firstAllowed = AMENDMENT_KINDS.find((k) => !amendmentProblem(k, contractStatus)) ?? null;
  const [kind, setKind] = useState<AmendmentKind | null>(initialKind && !amendmentProblem(initialKind, contractStatus) ? initialKind : firstAllowed);
  const [form, setForm] = useState<RequestForm>(() => ({
    reason: "",
    effectiveOn: today(),
    mode: "add_services",
    propertyId: null,
    until: "",
    noticeOn: today(),
    terminationOn: "",
    partyName: "",
    partyEmail: "",
    partyPhone: "",
    partyRole: "owner",
    clientId: null,
  }));
  const [busy, setBusy] = useState<"ask" | "now" | null>(null);
  /* Visits to move earlier before the termination: made only when it is sent (30 Nov 2026). */
  const [moves, setMoves] = useState<PendingMoves>({});
  const { confirm: confirmLeadTime, dialog: leadTimeDialog } = useConfirm();
  /* Ending early in one step: the approver decides the refund here (accepted reason = refund). */
  const [validReason, setValidReason] = useState(false);
  const set = <K extends keyof RequestForm>(key: K, value: RequestForm[K]) => setForm((cur) => ({ ...cur, [key]: value }));

  const parsed = useMemo(() => (kind ? amendmentRequestSchema.safeParse(bodyFor(kind, form)) : null), [kind, form]);
  const problem = parsed && !parsed.success ? (kind === "property_change" && !form.propertyId ? "Choose the new property" : (parsed.error.issues[0]?.message ?? "Check the details")) : null;

  const submit = async (now: boolean) => {
    if (!kind || !parsed?.success) return;
    setBusy(now ? "now" : "ask");
    try {
      /* The visits noted to move earlier, first, so the termination keeps them (30 Nov 2026). */
      if (kind === "early_termination" && Object.keys(moves).length) {
        const moved = await applyPendingMoves(
          moves,
          (visitId, date, insideLeadTime) => visitsService.boardAction({ action: "move", visitIds: [visitId], date, reason: MOVE_REASON, ...(insideLeadTime ? { insideLeadTime: true } : {}) }),
          (message) => confirmLeadTime({ title: "Book inside the access notice?", description: message, confirmText: "Move anyway" }),
        );
        if (moved) setMoves({});
      }
      const result = await renewalsService.requestAmendment(contractId, {
        ...bodyFor(kind, form),
        ...(now ? { decideNow: true, ...(kind === "early_termination" ? { validReason } : {}) } : {}),
      });
      toast.success(
        !now
          ? "Amendment requested. An approver has been told."
          : result.scheduledFor
            ? `${AMENDMENT_LABELS[kind]} approved. It takes effect on ${formatContractDate(result.scheduledFor)} and is applied automatically that day.`
            : `${AMENDMENT_LABELS[kind]} approved and applied.`,
      );
      onOpenChange(false);
      onRequested();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not ask for the amendment.");
      /* A one-step try that stopped after the request leaves it waiting: show it. */
      if (now) onRequested();
    } finally {
      setBusy(null);
    }
  };

  const dateField = (key: "effectiveOn" | "until" | "noticeOn" | "terminationOn", label: string, hint?: ReactNode, bounds?: { min?: string; max?: string }) => (
    <Field id={`${base}-${key}`} label={label} hint={hint}>
      <DateSelect id={`${base}-${key}`} value={form[key]} onChange={(value) => set(key, value)} min={bounds?.min} max={bounds?.max} />
    </Field>
  );
  /*
    30 Nov 2026: "End on" took any date and was silently dropped when it came
    before the 30 days' notice (10 Nov with notice on 30 Nov showed 30 Dec).
    It is offered only from the earliest end the notice allows to the
    contract's own end, and a date that cannot be used is said.
  */
  const isIsoDay = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v);
  const earliestEnd = isIsoDay(form.noticeOn) ? terminationEffective(form.noticeOn, null, 30, contractEnd) : null;
  const endNotUsed =
    isIsoDay(form.terminationOn) && earliestEnd
      ? form.terminationOn < earliestEnd
        ? `${formatContractDate(form.terminationOn)} is earlier than the 30 days' notice allows, so it ends on ${formatContractDate(earliestEnd)}.`
        : contractEnd && form.terminationOn > contractEnd
          ? `${formatContractDate(form.terminationOn)} is after the contract's end, so it ends on ${formatContractDate(contractEnd)}.`
          : null
      : null;

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <ActionDialogContent busy={busy !== null} className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{canApprove ? "Amend the contract" : "Request an amendment"}</DialogTitle>
          <DialogDescription>
            AMC {contractNumber || "contract"}.{" "}
            {canApprove
              ? "As an AMC approver you can approve and apply it now, in one step, or send it for approval."
              : "One AMC approver decides it; the contract changes only when it is applied."}
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-5 py-1">
          <div className="grid gap-2">
            <Label>What changes</Label>
            <RadioGroup value={kind ?? ""} onValueChange={(v) => setKind(v as AmendmentKind)} aria-label="Amendment" className="gap-2">
              {AMENDMENT_KINDS.map((k) => {
                const why = amendmentProblem(k, contractStatus);
                return (
                  <label
                    key={k}
                    htmlFor={`${base}-kind-${k}`}
                    className={cn(
                      "flex items-start gap-3 rounded-lg border p-3 text-sm",
                      why ? "cursor-not-allowed opacity-60" : "cursor-pointer",
                      kind === k && "border-brand/40 bg-brand-50",
                    )}
                  >
                    <RadioGroupItem id={`${base}-kind-${k}`} value={k} disabled={Boolean(why)} className="mt-0.5" />
                    <span className="grid gap-0.5">
                      <span className="font-medium">{AMENDMENT_LABELS[k]}</span>
                      <span className="text-muted-foreground text-xs">{why ?? AMENDMENT_HINTS[k]}</span>
                    </span>
                  </label>
                );
              })}
            </RadioGroup>
            {!firstAllowed ? <p className="text-muted-foreground text-xs">No amendment can be asked for on this contract as it stands.</p> : null}
          </div>

          {kind === "scope_change" ? (
            <>
              <div className="grid gap-2">
                <Label>How</Label>
                <RadioGroup value={form.mode} onValueChange={(v) => set("mode", v as RequestForm["mode"])} aria-label="Scope change" className="gap-2">
                  {(["add_services", "replace_contract"] as const).map((m) => (
                    <label key={m} htmlFor={`${base}-mode-${m}`} className="flex cursor-pointer items-center gap-3 text-sm">
                      <RadioGroupItem id={`${base}-mode-${m}`} value={m} />
                      {SCOPE_MODE_LABELS[m]}
                    </label>
                  ))}
                </RadioGroup>
              </div>
              {dateField("effectiveOn", "Effective from", form.mode === "replace_contract" ? "This contract ends and the new one starts on this date." : undefined)}
            </>
          ) : null}

          {kind === "property_change" ? (
            <>
              <PropertyPicker contractId={contractId} value={form.propertyId} onChange={(id) => set("propertyId", id)} />
              {dateField("effectiveOn", "Effective from", DATED_HINT)}
            </>
          ) : null}

          {kind === "hold" ? (
            <div className="grid gap-4 sm:grid-cols-2">
              {dateField("effectiveOn", "Hold from", DATED_HINT)}
              {dateField("until", "Until (optional)", "On this day the contract resumes by itself. Left empty, it stays on hold until a resume is applied.")}
            </div>
          ) : null}

          {kind === "resume" ? dateField("effectiveOn", "Resume from", DATED_HINT) : null}

          {kind === "transfer" ? (
            <TransferFields form={form} set={set} base={base} dateField={dateField("effectiveOn", "Takes over from", DATED_HINT)} />
          ) : null}

          {kind === "early_termination" ? (
            <div className="grid gap-3">
              <div className="grid gap-4 sm:grid-cols-2">
                {dateField("noticeOn", "Notice given on")}
                {dateField(
                  "terminationOn",
                  "End on (optional)",
                  earliestEnd ? `From ${formatContractDate(earliestEnd)}${contractEnd ? ` to ${formatContractDate(contractEnd)}` : ""}: at least 30 days after the notice.` : "Only if later than 30 days after the notice.",
                  { min: earliestEnd ?? undefined, max: contractEnd ?? undefined },
                )}
              </div>
              {/^\d{4}-\d{2}-\d{2}$/.test(form.noticeOn) ? (
                <p className="bg-muted/40 rounded-md px-3 py-2 text-sm">
                  Takes effect on{" "}
                  <span className="font-medium tabular-nums">{formatContractDate(terminationEffective(form.noticeOn, form.terminationOn || null, 30, contractEnd))}</span>
                  {contractEnd && terminationEffective(form.noticeOn, form.terminationOn || null) > contractEnd ? " (the contract's end date: the notice runs past it)" : ""}.
                  {endNotUsed ? <span className="text-warning block">{endNotUsed}</span> : null}
                  The approver decides whether the reason is accepted. If it is, the client is refunded for the unused part of the contract.
                </p>
              ) : null}
              {/* Which visits it calls off, and moving one earlier (30 Nov 2026, the user). */}
              {/^\d{4}-\d{2}-\d{2}$/.test(form.noticeOn) ? (
                <TerminationImpact
                  contractId={contractId}
                  effectiveOn={terminationEffective(form.noticeOn, form.terminationOn || null, 30, contractEnd)}
                  canMove
                  pending={moves}
                  onPendingChange={setMoves}
                />
              ) : null}
            </div>
          ) : null}

          {kind === "cancellation" ? (
            <p className="bg-muted/40 rounded-md px-3 py-2 text-sm">Once applied, the contract is cancelled and its visits are called off.</p>
          ) : null}

          {kind ? (
            <Field id={`${base}-reason`} label="Reason">
              <Textarea
                id={`${base}-reason`}
                rows={3}
                maxLength={1000}
                value={form.reason}
                onChange={(e) => set("reason", e.target.value)}
                placeholder="Why this is needed. The approver reads this."
              />
            </Field>
          ) : null}

          {canApprove && kind === "early_termination" ? (
            <label className="flex items-start gap-3 rounded-lg border p-3 text-sm">
              <Checkbox checked={validReason} onCheckedChange={(v) => setValidReason(v === true)} className="mt-0.5" aria-label="The reason is accepted" />
              <span>
                The reason is accepted (refund for the unused part)
                <span className="text-muted-foreground block text-xs">Used when you approve and apply it now; an approver decides it otherwise.</span>
              </span>
            </label>
          ) : null}
          {canApprove && kind === "early_termination" && validReason && /^\d{4}-\d{2}-\d{2}$/.test(form.noticeOn) ? (
            <RefundBreakdown basis={refundBasis} effectiveOn={terminationEffective(form.noticeOn, form.terminationOn || null, 30, contractEnd)} accepted />
          ) : null}

          {problem && form.reason.trim() ? <p className="text-muted-foreground text-xs">{problem}</p> : null}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={busy !== null}>
            Cancel
          </Button>
          {canApprove ? (
            <>
              <SubmitButton variant="outline" onClick={() => void submit(false)} pending={busy === "ask"} pendingLabel="Sending…" disabled={!parsed?.success || busy !== null} icon={<FilePen className="size-4" />}>
                Send for approval
              </SubmitButton>
              <SubmitButton onClick={() => void submit(true)} pending={busy === "now"} pendingLabel="Applying…" disabled={!parsed?.success || busy !== null} icon={<Check className="size-4" />}>
                Approve and apply now
              </SubmitButton>
            </>
          ) : (
            <SubmitButton onClick={() => void submit(false)} pending={busy === "ask"} pendingLabel="Sending…" disabled={!parsed?.success} icon={<FilePen className="size-4" />}>
              Request approval
            </SubmitButton>
          )}
        </DialogFooter>
        {leadTimeDialog}
      </ActionDialogContent>
    </Dialog>
  );
}

/** Another address of the same client: the contract's linked client, or one picked here when none is linked. */
function PropertyPicker({ contractId, value, onChange }: { contractId: string; value: string | null; onChange: (id: string | null) => void }) {
  const [linked, setLinked] = useState<{ customer: CustomerRecord | null; ready: boolean }>({ customer: null, ready: false });
  const [picked, setPicked] = useState<CustomerRecord | null>(null);
  const [property, setProperty] = useState<PropertyRecord | null>(null);

  useEffect(() => {
    let stale = false;
    amcContractsService.links(contractId).then(
      ({ links }) => !stale && setLinked({ customer: links.customer, ready: true }),
      () => !stale && setLinked({ customer: null, ready: true }),
    );
    return () => {
      stale = true;
    };
  }, [contractId]);

  const customer = linked.customer ?? picked;

  return (
    <div className="grid gap-3">
      {linked.ready && !linked.customer ? (
        <div className="grid gap-2">
          <Label>Client</Label>
          <p className="text-muted-foreground text-xs">This contract is not linked to a client record. Pick the client to choose one of their properties.</p>
          <CustomerSearch
            selectedId={picked?.id ?? null}
            onPick={(c) => {
              setPicked(c);
              setProperty(null);
              onChange(null);
            }}
          />
        </div>
      ) : null}
      <div className="grid gap-2">
        <Label>New property{customer ? ` (${customer.name})` : ""}</Label>
        <PropertySelect
          customerId={customer?.id ?? null}
          value={value}
          onChange={(p) => {
            setProperty(p);
            onChange(p?.id ?? null);
          }}
        />
        {property?.address ? <p className="text-muted-foreground text-xs">{property.address}</p> : null}
      </div>
    </div>
  );
}

function TransferFields({
  form,
  set,
  base,
  dateField,
}: {
  form: RequestForm;
  set: <K extends keyof RequestForm>(key: K, value: RequestForm[K]) => void;
  base: string;
  dateField: ReactNode;
}) {
  /*
    The new owner or tenant is picked from the client list, or added there
    with + (30 Nov 2026, the user). A client added here is saved in the
    portal now and put into Zoho FSM when the transfer takes effect, as a
    signed contract's client is (not before: it may not be approved).
  */
  const [adding, setAdding] = useState<{ typed: string; fromFsm: boolean } | null>(null);
  const [chosen, setChosen] = useState<CustomerRecord | null>(null);
  const pick = (c: CustomerRecord) => {
    setChosen(c);
    set("clientId", c.id);
    set("partyName", c.name);
    set("partyEmail", c.email ?? "");
    set("partyPhone", c.phone ?? "");
  };
  return (
    <div className="grid gap-4">
      {dateField}
      <Field id={`${base}-party`} label="New owner or tenant" hint={chosen ? undefined : "Search the client list, or add a new client with +."}>
        {chosen && form.clientId ? (
          <ChosenClientCard
            client={{ kind: "existing", customer: chosen }}
            onChange={() => {
              setChosen(null);
              set("clientId", null);
              set("partyName", "");
              set("partyEmail", "");
              set("partyPhone", "");
            }}
          />
        ) : (
          <ClientPicker onPick={pick} onAddNew={(typed, fromFsm) => setAdding({ typed, fromFsm })} />
        )}
      </Field>
      <NewClientDialog
        adding={adding}
        onClose={() => setAdding(null)}
        intro="Saved in the portal now, and put into Zoho FSM when the transfer takes effect."
        onAdd={async (added) => {
          try {
            const { customer } = await amcContractsService.createCustomer({
              name: added.name.trim(),
              phone: added.phone || null,
              email: added.email.trim() || null,
              company: added.company.trim() || null,
              maherId: added.maherId.trim() || null,
              customerType: added.company.trim() ? "company" : "individual",
              lifecycle: "prospect",
            });
            toast.success("Client added");
            pick(customer);
            setAdding(null);
          } catch (e) {
            toast.error(e instanceof Error ? e.message : "Could not add the client.");
          }
        }}
      />
      <Field id={`${base}-party-role`} label="Takes it over as">
        <Select value={form.partyRole} onValueChange={(v) => set("partyRole", v as RequestForm["partyRole"])}>
          <SelectTrigger className="w-full sm:w-1/2" id={`${base}-party-role`}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="owner">Owner</SelectItem>
            <SelectItem value="tenant">Tenant</SelectItem>
          </SelectContent>
        </Select>
      </Field>
    </div>
  );
}
