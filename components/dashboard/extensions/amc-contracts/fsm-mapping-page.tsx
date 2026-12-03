"use client";

import { useMemo, useState, type ReactNode } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import type { ColumnDef } from "@tanstack/react-table";
import {
  Activity,
  BriefcaseBusiness,
  CalendarClock,
  CircleCheck,
  CircleDashed,
  CircleX,
  Database,
  EllipsisVerticalIcon,
  ExternalLink,
  FileSignature,
  FileText,
  Plug,
  RefreshCw,
  Send,
  Settings2,
  ToggleRight,
  TriangleAlert,
  Workflow,
} from "lucide-react";
import { toast } from "sonner";

import { DataTable } from "@/components/data-table";
import { PageHeading, PillTabs, SectionCard, StatCard, StatCardGrid, TabCount } from "@/components/dashboard/shared/kaizen";
import { ErrorState, StatGridSkeleton, SubmitButton, useConfirm } from "@/components/dashboard/shared/kaizen-states";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { EmptyState } from "@/components/ui/empty-state";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { TruncatedText } from "@/components/ui/truncated-text";
import { JOB_FSM_STATE_LABELS, type FsmEventOutcome, type JobFsmState } from "@/lib/amc/fsm-overview";
import type { AmcJobKind } from "@/lib/amc/fsm-work-order";
import { cn } from "@/lib/utils";
import {
  fsmOverviewService,
  type FsmActivityRow,
  type FsmContractRow,
  type FsmEstimateRow,
  type FsmJobRow,
  type FsmOverviewResponse,
} from "@/modules/amc-contracts/fsm-overview-service";

import { ListToolbar } from "./call-out-shared";
import { formatContractDate, formatDateTime } from "./contract-status";
import { FsmServiceMapping } from "./fsm-service-mapping";
import { ModuleGuide } from "./module-guide";
import { useAmcData } from "./use-amc-data";

/*
  AMC -> FSM mapping (2 Dec 2026, the user): "show fsm related stuff, mean
  which data pushed to fsm, what are the errors, what are the sync options".
  One page: what is switched on, every job, estimate, client and contract
  slot the portal sends to Zoho FSM with its state and FSM's refusal, the
  service mapping, and the history of every send. Each record is sent again
  from its row, through the record's own route and rights.
*/

const TABS = ["overview", "jobs", "estimates", "contracts", "services", "history"] as const;
type Tab = (typeof TABS)[number];

const TONE = {
  good: "bg-success/10 text-success",
  warn: "bg-warning/10 text-warning",
  bad: "bg-danger/10 text-danger",
  brand: "bg-brand-50 text-brand",
  neutral: "bg-mist text-ink-soft",
} as const;
type Tone = keyof typeof TONE;

function Pill({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <Badge variant="secondary" className={cn("rounded-sm border-none font-medium whitespace-nowrap", TONE[tone])}>
      {children}
    </Badge>
  );
}

const JOB_TONE: Record<JobFsmState, Tone> = {
  completed: "good",
  booked: "good",
  in_progress: "brand",
  needs_send: "warn",
  error: "bad",
  not_sent: "neutral",
  cancelled: "neutral",
};
const OUTCOME_TONE: Record<FsmEventOutcome, Tone> = { done: "good", failed: "bad", skipped: "neutral" };
const OUTCOME_LABEL: Record<FsmEventOutcome, string> = { done: "Done", failed: "Failed", skipped: "Not sent" };
const KIND_LABEL: Record<AmcJobKind, string> = { ppm: "PPM visit", call_out: "Call out", additional_work: "Additional work" };
const ESTIMATE_TYPE_LABEL: Record<FsmEstimateRow["type"], string> = { proposal: "Proposal", call_out: "Call out quotation", additional_work: "Additional work quotation" };
const humanize = (s: string) => s.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

/** The table state every tab keeps: search, one segment, a page. */
function useListState<S extends string>(initial: S) {
  const [search, setSearch] = useState("");
  const [segment, setSegmentState] = useState<S>(initial);
  const [page, setPage] = useState(0);
  const [pageSize, setPageSizeState] = useState(25);
  return {
    search,
    setSearch: (v: string) => {
      setSearch(v);
      setPage(0);
    },
    segment,
    setSegment: (v: S) => {
      setSegmentState(v);
      setPage(0);
    },
    page,
    setPage,
    pageSize,
    setPageSize: (n: number) => {
      setPageSizeState(n);
      setPage(0);
    },
  };
}

const matches = (term: string, values: Array<string | null | undefined>) => !term || values.some((v) => (v ?? "").toLowerCase().includes(term));

function RowMenu({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex justify-end" onClick={(e) => e.stopPropagation()}>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon" className="size-8" aria-label={label}>
            <EllipsisVerticalIcon className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">{children}</DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

function Identity({ icon, title, href, subtitle }: { icon: ReactNode; title: string; href?: string | null; subtitle?: string | null }) {
  return (
    <div className="flex items-center gap-2.5">
      <span className="bg-muted text-muted-foreground flex size-8 shrink-0 items-center justify-center rounded-full [&_svg]:size-4">{icon}</span>
      <div className="flex max-w-[240px] min-w-0 flex-col">
        {href ? (
          <Link href={href} className="truncate font-medium hover:underline" onClick={(e) => e.stopPropagation()}>
            {title}
          </Link>
        ) : (
          <span className="truncate font-medium">{title}</span>
        )}
        <TruncatedText className="text-muted-foreground text-xs">{subtitle || "—"}</TruncatedText>
      </div>
    </div>
  );
}

/** A state badge with its reason under it. */
function StateCell({ tone, label, reason }: { tone: Tone; label: string; reason?: string | null }) {
  return (
    <div className="flex max-w-[300px] min-w-0 flex-col items-start gap-1">
      <Pill tone={tone}>{label}</Pill>
      {reason ? <TruncatedText className={cn("text-xs", tone === "bad" ? "text-danger" : "text-muted-foreground")}>{reason}</TruncatedText> : null}
    </div>
  );
}

const muted = (text: string) => <span className="text-muted-foreground text-sm">{text}</span>;

/* ------------------------------------------------------------------ */
/* The page                                                            */
/* ------------------------------------------------------------------ */

export function FsmMappingPage() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const asked = params.get("tab");
  const tab: Tab = (TABS as readonly string[]).includes(asked ?? "") ? (asked as Tab) : "overview";
  const setTab = (next: string) => {
    const q = new URLSearchParams(params.toString());
    if (next === "overview") q.delete("tab");
    else q.set("tab", next);
    router.replace(`${pathname}${q.size ? `?${q.toString()}` : ""}`, { scroll: false });
  };

  const { data, error, loading, reload } = useAmcData(() => fsmOverviewService.overview(), "fsm-overview");
  const { confirm, dialog } = useConfirm();
  const [testing, setTesting] = useState(false);

  const counts = useMemo(() => {
    const jobs = data?.jobs ?? [];
    const estimates = data?.estimates ?? [];
    const contracts = data?.contracts ?? [];
    return {
      jobErrors: jobs.filter((j) => j.state === "error").length,
      notInStep: jobs.filter((j) => j.state === "needs_send").length,
      inFsm: jobs.filter((j) => j.workOrder).length,
      estimateErrors: estimates.filter((e) => e.state === "error").length,
      estimatesInFsm: estimates.filter((e) => e.state === "in_fsm").length,
      clientsInFsm: contracts.filter((c) => c.fsmContactId).length,
      slotFailures: contracts.filter((c) => c.slot?.outcome === "failed").length,
      clientFailures: contracts.filter((c) => c.clientFailed).length,
      contracts: contracts.length,
    };
  }, [data]);

  const testConnection = async () => {
    setTesting(true);
    try {
      const r = await fsmOverviewService.testConnection();
      if (r.ok) toast.success(r.message || "Zoho FSM answered.");
      else toast.error(r.message || "Zoho FSM did not answer.");
    } finally {
      setTesting(false);
    }
  };

  /** One send, confirmed first; FSM's refusal stays on the dialog. */
  const run = async (title: string, description: string, confirmText: string, act: () => Promise<{ ok: boolean; message: string }>, success: string) => {
    let message = "";
    const done = await confirm({
      title,
      description,
      confirmText,
      action: async () => {
        const r = await act();
        if (!r.ok) throw new Error(r.message || "Zoho FSM did not take it.");
        message = r.message;
      },
    });
    if (!done) return;
    toast.success(message && message !== "Nothing to move." ? `${success}. ${message}` : success);
    reload();
  };

  const notMigrated = data?.setup.filter((s) => !s.done) ?? [];
  const failures = counts.jobErrors + counts.estimateErrors + counts.slotFailures + counts.clientFailures;

  return (
    <div className="flex w-full flex-1 flex-col gap-6">
      <PageHeading
        eyebrow="AMC"
        title="FSM mapping"
        info={<ModuleGuide module="fsmMapping" />}
        description="What the portal sends to Zoho FSM, what FSM refused, and how to send it again."
        actions={
          <SubmitButton variant="outline" pending={testing} pendingLabel="Testing…" icon={<Plug className="size-4" />} onClick={() => void testConnection()}>
            Test connection
          </SubmitButton>
        }
      />

      {data && data.mode !== "on" ? (
        <Alert variant="warning">
          <TriangleAlert className="text-warning" />
          <AlertTitle>{data.mode === "read" ? "Zoho FSM is read only on this server" : "Zoho FSM is switched off on this server"}</AlertTitle>
          <AlertDescription>
            Nothing is created or changed in FSM from here, so sends below answer &ldquo;not taking changes&rdquo;. The live site sends normally.
          </AlertDescription>
        </Alert>
      ) : null}
      {notMigrated.length ? (
        <Alert variant="warning">
          <Database className="text-warning" />
          <AlertTitle>Not set up on this database yet</AlertTitle>
          <AlertDescription>
            {notMigrated.map((s) => `${s.label} (${s.id})`).join(", ")}. Apply {notMigrated.length === 1 ? "this migration" : "these migrations"} to send and track them.
          </AlertDescription>
        </Alert>
      ) : null}
      {error ? <ErrorState title="Could not load the FSM overview" message={error} onRetry={reload} /> : null}

      {loading ? (
        <StatGridSkeleton count={4} />
      ) : data ? (
        <StatCardGrid columns={4}>
          <StatCard
            label="FSM refused"
            value={failures}
            headline={failures ? "Jobs, estimates or contracts to send again" : "Nothing refused"}
            tone={failures ? "bad" : "neutral"}
            onSelect={() => setTab(counts.jobErrors ? "jobs" : counts.estimateErrors ? "estimates" : "contracts")}
            selectLabel="Show what FSM refused"
          />
          <StatCard
            label="Jobs not in step"
            value={counts.notInStep}
            headline={counts.notInStep ? "Changed in the portal, not in FSM" : "FSM matches the portal"}
            tone={counts.notInStep ? "review" : "neutral"}
            onSelect={() => setTab("jobs")}
            selectLabel="Show the jobs"
          />
          <StatCard label="Jobs in FSM" value={counts.inFsm} headline="With a work order" tone="good" onSelect={() => setTab("jobs")} selectLabel="Show the jobs" />
          <StatCard
            label="Clients in FSM"
            value={`${counts.clientsInFsm} / ${counts.contracts}`}
            headline="Contracts whose client is in FSM"
            tone={counts.clientsInFsm < counts.contracts ? "review" : "good"}
            onSelect={() => setTab("contracts")}
            selectLabel="Show the contracts"
          />
        </StatCardGrid>
      ) : null}

      <Tabs value={tab} onValueChange={setTab}>
        <TabsList className="h-auto w-full flex-wrap justify-start gap-1 group-data-horizontal/tabs:h-auto">
          <TabsTrigger value="overview">Overview</TabsTrigger>
          <TabsTrigger value="jobs">
            Jobs
            <TabCount value={counts.jobErrors + counts.notInStep} />
          </TabsTrigger>
          <TabsTrigger value="estimates">
            Estimates
            <TabCount value={counts.estimateErrors} />
          </TabsTrigger>
          <TabsTrigger value="contracts">
            Clients &amp; contracts
            <TabCount value={counts.contracts - counts.clientsInFsm + counts.slotFailures} />
          </TabsTrigger>
          <TabsTrigger value="services">Services</TabsTrigger>
          <TabsTrigger value="history">History</TabsTrigger>
        </TabsList>

        <TabsContent value="overview" className="mt-4 flex flex-col gap-6">
          <OverviewTab data={data} loading={loading} />
        </TabsContent>
        <TabsContent value="jobs" className="mt-4">
          <JobsTab data={data} loading={loading} reload={reload} run={run} confirm={confirm} />
        </TabsContent>
        <TabsContent value="estimates" className="mt-4">
          <EstimatesTab data={data} loading={loading} reload={reload} run={run} />
        </TabsContent>
        <TabsContent value="contracts" className="mt-4">
          <ContractsTab data={data} loading={loading} reload={reload} run={run} />
        </TabsContent>
        <TabsContent value="services" className="mt-4 flex flex-col gap-6">
          {tab === "services" ? <FsmServiceMapping embedded /> : null}
        </TabsContent>
        <TabsContent value="history" className="mt-4">
          <HistoryTab data={data} loading={loading} reload={reload} />
        </TabsContent>
      </Tabs>
      {dialog}
    </div>
  );
}

type Run = (title: string, description: string, confirmText: string, act: () => Promise<{ ok: boolean; message: string }>, success: string) => Promise<void>;
type Confirm = ReturnType<typeof useConfirm>["confirm"];
interface TabProps {
  data: FsmOverviewResponse | null;
  loading: boolean;
  reload: () => void;
  run: Run;
}

/* ------------------------------------------------------------------ */
/* Overview: the switches, the setup, and what goes to FSM when        */
/* ------------------------------------------------------------------ */

const FLOW: Array<{ record: string; when: string; holds: string }> = [
  { record: "Client", when: "When the contract is signed, or Put client in FSM", holds: "A contact (or company) with the property as its address" },
  { record: "Contract", when: "On signing, and whenever its status, end date or renewal changes", holds: "Number, dates, value and status in a Contract 1-5 slot on the client" },
  { record: "Proposal", when: "On its first share; again when a new version is shared", holds: "An estimate whose number the proposal takes; marked sent, approved or rejected with the client's answer" },
  { record: "Quotation", when: "When a call out or additional work quotation is generated", holds: "An estimate with its lines; the quotation takes its number" },
  { record: "Job", when: "Once it has a date and a crew", holds: "A work order and an appointment for the crew, with a link to the job in the portal" },
  { record: "Job change", when: "Moved, crew changed, taken off the schedule or cancelled", holds: "The appointment moved or cancelled; a cancelled job cancels its work order" },
  { record: "Job closed", when: "When the job is closed in the portal", holds: "The work order completed (covered work at AED 0 and not chargeable, extra work priced)" },
];

function OverviewTab({ data, loading }: { data: FsmOverviewResponse | null; loading: boolean }) {
  if (loading || !data) return null;
  return (
    <>
      <div className="grid gap-6 lg:grid-cols-2">
        <SectionCard title="Sync options" description="What is sent to FSM from this server. Set on the server by whoever deploys it." icon={<ToggleRight />} bodyClassName="border-t">
          <ul className="divide-y">
            {data.switches.map((s) => (
              <li key={s.key} className="flex items-start justify-between gap-4 px-5 py-3">
                <div className="min-w-0">
                  <p className="text-sm font-medium">{s.label}</p>
                  <p className="text-muted-foreground text-xs">{s.detail}</p>
                </div>
                <Pill tone={s.on ? "good" : s.value === "Off" ? "neutral" : "warn"}>{s.value}</Pill>
              </li>
            ))}
          </ul>
        </SectionCard>
        <div className="flex flex-col gap-6">
          <SectionCard title="Setup" description="The database changes each part needs." icon={<Database />} bodyClassName="border-t">
            <ul className="divide-y">
              {data.setup.map((s) => (
                <li key={s.id} className="flex items-start justify-between gap-4 px-5 py-3">
                  <div className="min-w-0">
                    <p className="text-sm font-medium">{s.label}</p>
                    <p className="text-muted-foreground text-xs">
                      {s.detail} <span className="tabular-nums">Migration {s.id}.</span>
                    </p>
                  </div>
                  <Pill tone={s.done ? "good" : "warn"}>{s.done ? "Applied" : "Not applied"}</Pill>
                </li>
              ))}
              <li className="flex items-start justify-between gap-4 px-5 py-3">
                <div className="min-w-0">
                  <p className="text-sm font-medium">Service mapping</p>
                  <p className="text-muted-foreground text-xs">AMC services with an active FSM service (Services tab).</p>
                </div>
                <Pill tone={data.services && data.services.mapped ? "good" : "warn"}>{data.services ? `${data.services.mapped} mapped` : "Not set up"}</Pill>
              </li>
            </ul>
          </SectionCard>
          <SectionCard title="FSM ids used" description="Optional server settings. Left empty, the fallback is used." icon={<Settings2 />} bodyClassName="border-t">
            <ul className="divide-y">
              {data.settings.map((s) => (
                <li key={s.key} className="flex items-start justify-between gap-4 px-5 py-3">
                  <div className="min-w-0">
                    <p className="text-sm font-medium">{s.label}</p>
                    <p className="text-muted-foreground text-xs">{s.value ? s.key : `Not set: ${s.fallback}`}</p>
                  </div>
                  {s.value ? <span className="text-sm tabular-nums">{s.value}</span> : <Pill tone="neutral">Fallback</Pill>}
                </li>
              ))}
            </ul>
          </SectionCard>
        </div>
      </div>
      <SectionCard title="What goes to FSM, and when" description="Each record the portal sends, the moment it is sent, and what FSM then holds." icon={<Workflow />} bodyClassName="border-t">
        <ul className="divide-y">
          {FLOW.map((f) => (
            <li key={f.record} className="grid gap-1 px-5 py-3 sm:grid-cols-[160px_1fr_1.3fr] sm:gap-4">
              <span className="text-sm font-medium">{f.record}</span>
              <span className="text-muted-foreground text-sm">{f.when}</span>
              <span className="text-sm">{f.holds}</span>
            </li>
          ))}
        </ul>
      </SectionCard>
    </>
  );
}

/* ------------------------------------------------------------------ */
/* Jobs                                                                */
/* ------------------------------------------------------------------ */

const JOB_SEGMENTS = ["all", "error", "needs_send", "booked", "in_progress", "completed", "not_sent", "cancelled"] as const;
type JobSegment = (typeof JOB_SEGMENTS)[number];

function JobsTab({ data, loading, reload, run, confirm }: TabProps & { confirm: Confirm }) {
  const router = useRouter();
  const s = useListState<JobSegment>("all");
  const [kind, setKind] = useState("any");
  const all = useMemo(() => data?.jobs ?? [], [data]);
  const term = s.search.trim().toLowerCase();
  const ofKind = all.filter((j) => kind === "any" || j.kind === kind);
  const matching = ofKind.filter((j) => (s.segment === "all" || j.state === s.segment) && matches(term, [j.ref, j.client, j.contractNumber, j.workOrder, j.appointment]));
  const rows = matching.slice(s.page * s.pageSize, (s.page + 1) * s.pageSize);
  const due = all.filter((j) => j.state === "error" || j.state === "needs_send").length;

  const sendAll = async () => {
    let summary = "";
    const done = await confirm({
      title: `Send ${due} job${due === 1 ? "" : "s"} to FSM again?`,
      description: `Every job FSM refused or that is out of step is sent again, up to 25 at a time: a closed job is completed in FSM, any other is booked, moved or cancelled as its schedule stands. This changes Zoho FSM.`,
      confirmText: "Send again",
      action: async () => {
        const r = await fsmOverviewService.resendJobs();
        if (!r.sent && r.failed) throw new Error(r.problems.join("\n") || "Zoho FSM did not take them.");
        summary = `${r.sent} sent${r.failed ? `, ${r.failed} refused` : ""}${r.left ? `, ${r.left} still to send` : ""}`;
      },
    });
    if (!done) return;
    toast.success(summary);
    reload();
  };

  const columns: ColumnDef<FsmJobRow>[] = [
    {
      id: "job",
      header: "Job",
      cell: ({ row }) => <Identity icon={<BriefcaseBusiness />} title={row.original.ref} href={row.original.href} subtitle={row.original.client} />,
    },
    { id: "type", header: "Type", cell: ({ row }) => <span className="text-sm whitespace-nowrap">{KIND_LABEL[row.original.kind]}</span> },
    {
      id: "date",
      header: "Date",
      cell: ({ row }) => (
        <span className="flex flex-col text-sm whitespace-nowrap">
          <span className="tabular-nums">{row.original.start ? formatContractDate(row.original.start) : "—"}</span>
          <span className="text-muted-foreground text-xs">
            {humanize(row.original.status)}
            {row.original.crew ? ` · ${row.original.crew} in crew` : ""}
          </span>
        </span>
      ),
    },
    {
      id: "fsm",
      header: "In FSM",
      cell: ({ row }) =>
        row.original.workOrder ? (
          <span className="flex flex-col text-sm whitespace-nowrap">
            <span className="tabular-nums">{row.original.workOrder}</span>
            <span className="text-muted-foreground text-xs tabular-nums">{row.original.appointment ?? "No appointment"}</span>
          </span>
        ) : (
          muted("Not in FSM")
        ),
    },
    {
      id: "state",
      header: "State",
      cell: ({ row }) => <StateCell tone={JOB_TONE[row.original.state]} label={JOB_FSM_STATE_LABELS[row.original.state]} reason={row.original.reason} />,
    },
    {
      id: "synced",
      header: "Last sent",
      cell: ({ row }) => <span className="text-muted-foreground text-sm whitespace-nowrap">{row.original.syncedAt ? formatDateTime(row.original.syncedAt) : "Never"}</span>,
    },
    {
      id: "actions",
      header: () => <span className="sr-only">Actions</span>,
      cell: ({ row }) => {
        const j = row.original;
        const again = Boolean(j.workOrder || j.state === "error");
        return (
          <RowMenu label={`Actions for ${j.ref}`}>
            <DropdownMenuItem onSelect={() => router.push(j.href)}>
              <ExternalLink className="size-4" /> Open job
            </DropdownMenuItem>
            {data?.jobsMigrated ? (
              <DropdownMenuItem
                onSelect={() =>
                  void run(
                    `Send ${j.ref} to FSM${again ? " again" : ""}?`,
                    "FSM is brought in step with the job as it stands now: a closed job is completed, a scheduled one booked or moved for its crew, one off the schedule has its appointment cancelled. This changes Zoho FSM.",
                    again ? "Send again" : "Send",
                    () => fsmOverviewService.sendJob(j.kind, j.id),
                    `${j.ref} sent to Zoho FSM`,
                  )
                }
              >
                <Send className="size-4" /> {again ? "Send to FSM again" : "Send to FSM"}
              </DropdownMenuItem>
            ) : null}
          </RowMenu>
        );
      },
    },
  ];

  const segmentCount = (seg: JobSegment) => (seg === "all" ? ofKind.length : ofKind.filter((j) => j.state === seg).length);
  return (
    <Card className="py-0">
      <DataTable
        columns={columns}
        data={rows}
        loading={loading}
        rowCount={matching.length}
        pageSize={s.pageSize}
        currentPage={s.page}
        isPagination
        onPageChange={s.setPage}
        onPageSizeChange={s.setPageSize}
        onGlobalFilterChange={s.setSearch}
        handleRowClick={(row) => router.push(row.href)}
        toolbar={
          <div>
            <ListToolbar
              search={s.search}
              onSearchChange={s.setSearch}
              placeholder="Search job, client, contract or work order…"
              searchLabel="Search jobs"
              loading={loading}
              filters={[
                {
                  label: "Type",
                  value: kind,
                  onChange: (v) => {
                    setKind(v);
                    s.setPage(0);
                  },
                  options: [{ value: "any", label: "All types", count: all.length }, ...(["ppm", "call_out", "additional_work"] as const).map((k) => ({ value: k, label: KIND_LABEL[k], count: all.filter((j) => j.kind === k).length }))],
                },
              ]}
              extra={
                data?.canResendAll && data.jobsMigrated && due ? (
                  <Button variant="outline" onClick={() => void sendAll()}>
                    <RefreshCw className="size-4" />
                    <span className="hidden sm:inline">Send {due} again</span>
                  </Button>
                ) : null
              }
              pageSize={s.pageSize}
              onPageSizeChange={s.setPageSize}
              onRefresh={reload}
            />
            <div className="px-4 pb-4">
              <PillTabs
                tabs={JOB_SEGMENTS.map((seg) => ({ value: seg, label: seg === "all" ? "All" : JOB_FSM_STATE_LABELS[seg], count: segmentCount(seg) }))}
                value={s.segment}
                onChange={s.setSegment}
              />
            </div>
          </div>
        }
        emptyState={
          <EmptyState
            icon={<CalendarClock />}
            title={all.length ? "No matching jobs" : "No AMC jobs yet"}
            description={all.length ? "No job matches this search, type and state." : "Planned visits, call outs and additional work show here with their FSM work order once they exist."}
          />
        }
      />
    </Card>
  );
}

/* ------------------------------------------------------------------ */
/* Estimates                                                           */
/* ------------------------------------------------------------------ */

const ESTIMATE_SEGMENTS = ["all", "error", "in_fsm", "not_sent"] as const;
type EstimateSegment = (typeof ESTIMATE_SEGMENTS)[number];
const ESTIMATE_SEGMENT_LABEL: Record<EstimateSegment, string> = { all: "All", error: "FSM refused", in_fsm: "In FSM", not_sent: "Not in FSM" };

function EstimatesTab({ data, loading, reload, run }: TabProps) {
  const router = useRouter();
  const s = useListState<EstimateSegment>("all");
  const all = useMemo(() => data?.estimates ?? [], [data]);
  const term = s.search.trim().toLowerCase();
  const matching = all.filter((e) => (s.segment === "all" || e.state === s.segment) && matches(term, [e.number, e.portalNumber, e.client, e.estimateNumber]));
  const rows = matching.slice(s.page * s.pageSize, (s.page + 1) * s.pageSize);

  const columns: ColumnDef<FsmEstimateRow>[] = [
    {
      id: "number",
      header: "Number",
      cell: ({ row }) => (
        <Identity
          icon={row.original.type === "proposal" ? <FileSignature /> : <FileText />}
          title={row.original.number}
          href={row.original.href || null}
          subtitle={[row.original.client, row.original.portalNumber ? `was ${row.original.portalNumber}` : null].filter(Boolean).join(" · ")}
        />
      ),
    },
    { id: "type", header: "Type", cell: ({ row }) => <span className="text-sm whitespace-nowrap">{ESTIMATE_TYPE_LABEL[row.original.type]}</span> },
    { id: "status", header: "In the portal", cell: ({ row }) => <span className="text-sm whitespace-nowrap">{humanize(row.original.status)}</span> },
    {
      id: "estimate",
      header: "FSM estimate",
      cell: ({ row }) =>
        row.original.estimateNumber ? (
          <span className="flex flex-col text-sm whitespace-nowrap">
            <span className="tabular-nums">
              {row.original.estimateNumber}
              {row.original.version ? <span className="text-muted-foreground"> · v{row.original.version}</span> : null}
            </span>
            <span className="text-muted-foreground text-xs">{row.original.fsmStatus ?? "Status not read yet"}</span>
          </span>
        ) : (
          muted("None")
        ),
    },
    {
      id: "state",
      header: "State",
      cell: ({ row }) => (
        <StateCell
          tone={row.original.state === "error" ? "bad" : row.original.state === "in_fsm" ? "good" : "neutral"}
          label={ESTIMATE_SEGMENT_LABEL[row.original.state]}
          reason={row.original.error ?? (row.original.state === "not_sent" ? (row.original.type === "proposal" ? "Shared before FSM numbers were switched on" : "Not created in FSM yet") : null)}
        />
      ),
    },
    {
      id: "synced",
      header: "Last synced",
      cell: ({ row }) => <span className="text-muted-foreground text-sm whitespace-nowrap">{row.original.syncedAt ? formatDateTime(row.original.syncedAt) : "Never"}</span>,
    },
    {
      id: "actions",
      header: () => <span className="sr-only">Actions</span>,
      cell: ({ row }) => {
        const e = row.original;
        return (
          <RowMenu label={`Actions for ${e.number}`}>
            {e.href ? (
              <DropdownMenuItem onSelect={() => router.push(e.href)}>
                <ExternalLink className="size-4" /> Open {e.type === "proposal" ? "proposal" : "job"}
              </DropdownMenuItem>
            ) : null}
            {e.type === "proposal" && e.state !== "not_sent" && data?.canSyncEstimates ? (
              <DropdownMenuItem
                onSelect={() =>
                  void run(
                    `Sync ${e.number}'s estimate status to FSM?`,
                    "The FSM estimate is marked sent, approved or rejected to match the proposal in the portal. This changes Zoho FSM.",
                    "Sync status",
                    () => fsmOverviewService.syncEstimate(e.id),
                    `${e.number} synced to Zoho FSM`,
                  )
                }
              >
                <RefreshCw className="size-4" /> Sync status to FSM
              </DropdownMenuItem>
            ) : null}
            {e.type !== "proposal" && !e.estimateNumber && e.entityId && e.status !== "void" ? (
              <DropdownMenuItem
                onSelect={() =>
                  void run(
                    `Create ${e.number} in FSM?`,
                    "The quotation is created as an FSM estimate and takes its number. This changes Zoho FSM.",
                    "Create in FSM",
                    () => fsmOverviewService.retryQuotation(e.type as "call_out" | "additional_work", e.entityId!),
                    `${e.number} created in Zoho FSM`,
                  )
                }
              >
                <Send className="size-4" /> Create in FSM
              </DropdownMenuItem>
            ) : null}
          </RowMenu>
        );
      },
    },
  ];

  return (
    <Card className="py-0">
      <DataTable
        columns={columns}
        data={rows}
        loading={loading}
        rowCount={matching.length}
        pageSize={s.pageSize}
        currentPage={s.page}
        isPagination
        onPageChange={s.setPage}
        onPageSizeChange={s.setPageSize}
        onGlobalFilterChange={s.setSearch}
        handleRowClick={(row) => row.href && router.push(row.href)}
        toolbar={
          <div>
            <ListToolbar
              search={s.search}
              onSearchChange={s.setSearch}
              placeholder="Search number, client or FSM estimate…"
              searchLabel="Search estimates"
              loading={loading}
              filters={[]}
              pageSize={s.pageSize}
              onPageSizeChange={s.setPageSize}
              onRefresh={reload}
            />
            <div className="px-4 pb-4">
              <PillTabs
                tabs={ESTIMATE_SEGMENTS.map((seg) => ({ value: seg, label: ESTIMATE_SEGMENT_LABEL[seg], count: seg === "all" ? all.length : all.filter((e) => e.state === seg).length }))}
                value={s.segment}
                onChange={s.setSegment}
              />
            </div>
          </div>
        }
        emptyState={
          <EmptyState
            icon={<FileSignature />}
            title={all.length ? "No matching estimates" : "No estimates yet"}
            description={all.length ? "No proposal or quotation matches this search and state." : "Proposals show here once shared with the client, and call out and additional work quotations once generated."}
          />
        }
      />
    </Card>
  );
}

/* ------------------------------------------------------------------ */
/* Clients and contracts                                               */
/* ------------------------------------------------------------------ */

const CONTRACT_SEGMENTS = ["all", "missing", "slot_failed", "in_fsm"] as const;
type ContractSegment = (typeof CONTRACT_SEGMENTS)[number];
const CONTRACT_SEGMENT_LABEL: Record<ContractSegment, string> = { all: "All", missing: "Client not in FSM", slot_failed: "Contract refused", in_fsm: "In FSM" };
const contractSegment = (c: FsmContractRow): Exclude<ContractSegment, "all"> => (!c.fsmContactId ? "missing" : c.slot?.outcome === "failed" ? "slot_failed" : "in_fsm");

function ContractsTab({ data, loading, reload, run }: TabProps) {
  const router = useRouter();
  const s = useListState<ContractSegment>("all");
  const all = useMemo(() => data?.contracts ?? [], [data]);
  const term = s.search.trim().toLowerCase();
  const matching = all.filter((c) => (s.segment === "all" || contractSegment(c) === s.segment) && matches(term, [c.number, c.client, c.fsmContactName]));
  const rows = matching.slice(s.page * s.pageSize, (s.page + 1) * s.pageSize);

  const columns: ColumnDef<FsmContractRow>[] = [
    { id: "contract", header: "Contract", cell: ({ row }) => <Identity icon={<FileSignature />} title={row.original.number} href={row.original.href} subtitle={row.original.client} /> },
    { id: "status", header: "Status", cell: ({ row }) => <span className="text-sm whitespace-nowrap">{humanize(row.original.status)}</span> },
    {
      id: "client",
      header: "FSM client",
      cell: ({ row }) =>
        row.original.fsmContactId ? (
          <StateCell tone="good" label="In FSM" reason={row.original.fsmContactName ?? row.original.fsmContactId} />
        ) : (
          <StateCell tone={row.original.clientFailed ? "bad" : "warn"} label="Not in FSM" reason={row.original.clientProblem ?? "Put into FSM when the contract is signed."} />
        ),
    },
    {
      id: "slot",
      header: "Contract in FSM",
      cell: ({ row }) => {
        const slot = row.original.slot;
        if (!slot) return muted(row.original.fsmContactId ? "Not written yet" : "Waits for the client");
        return (
          <div className="flex flex-col gap-0.5">
            <StateCell tone={OUTCOME_TONE[slot.outcome]} label={slot.outcome === "done" ? "Written" : OUTCOME_LABEL[slot.outcome]} reason={slot.detail} />
            <span className="text-muted-foreground text-xs whitespace-nowrap">{formatDateTime(slot.at)}</span>
          </div>
        );
      },
    },
    {
      id: "actions",
      header: () => <span className="sr-only">Actions</span>,
      cell: ({ row }) => {
        const c = row.original;
        return (
          <RowMenu label={`Actions for ${c.number}`}>
            <DropdownMenuItem onSelect={() => router.push(c.href)}>
              <ExternalLink className="size-4" /> Open contract
            </DropdownMenuItem>
            {c.fsmContactId ? (
              <DropdownMenuItem
                onSelect={() =>
                  void run(
                    `Write ${c.number} to FSM again?`,
                    "The contract's number, dates, value and status are written again into its Contract slot on the FSM client. This changes Zoho FSM.",
                    "Write to FSM",
                    () => fsmOverviewService.syncContract(c.id),
                    `${c.number} written to Zoho FSM`,
                  )
                }
              >
                <RefreshCw className="size-4" /> Write contract to FSM
              </DropdownMenuItem>
            ) : (
              <DropdownMenuItem
                onSelect={() =>
                  void run(
                    `Put ${c.client ?? "the client"} into FSM?`,
                    "The contract's client is created in Zoho FSM (or matched to an existing FSM client), with the property as an address, and the contract is written to it. This changes Zoho FSM.",
                    "Put in FSM",
                    () => fsmOverviewService.putClient(c.id),
                    `${c.client ?? "Client"} is in Zoho FSM`,
                  )
                }
              >
                <Send className="size-4" /> Put client in FSM
              </DropdownMenuItem>
            )}
          </RowMenu>
        );
      },
    },
  ];

  return (
    <Card className="py-0">
      <DataTable
        columns={columns}
        data={rows}
        loading={loading}
        rowCount={matching.length}
        pageSize={s.pageSize}
        currentPage={s.page}
        isPagination
        onPageChange={s.setPage}
        onPageSizeChange={s.setPageSize}
        onGlobalFilterChange={s.setSearch}
        handleRowClick={(row) => router.push(row.href)}
        toolbar={
          <div>
            <ListToolbar
              search={s.search}
              onSearchChange={s.setSearch}
              placeholder="Search contract or client…"
              searchLabel="Search contracts"
              loading={loading}
              filters={[]}
              pageSize={s.pageSize}
              onPageSizeChange={s.setPageSize}
              onRefresh={reload}
            />
            <div className="px-4 pb-4">
              <PillTabs
                tabs={CONTRACT_SEGMENTS.map((seg) => ({ value: seg, label: CONTRACT_SEGMENT_LABEL[seg], count: seg === "all" ? all.length : all.filter((c) => contractSegment(c) === seg).length }))}
                value={s.segment}
                onChange={s.setSegment}
              />
            </div>
          </div>
        }
        emptyState={
          <EmptyState
            icon={<FileSignature />}
            title={all.length ? "No matching contracts" : "No contracts yet"}
            description={all.length ? "No contract matches this search and state." : "Contracts show here once a proposal is signed, with their FSM client and contract slot."}
          />
        }
      />
    </Card>
  );
}

/* ------------------------------------------------------------------ */
/* History                                                             */
/* ------------------------------------------------------------------ */

const HISTORY_SEGMENTS = ["all", "failed", "done", "skipped"] as const;
type HistorySegment = (typeof HISTORY_SEGMENTS)[number];
const HISTORY_SEGMENT_LABEL: Record<HistorySegment, string> = { all: "All", failed: "Failed", done: "Done", skipped: "Not sent" };

function HistoryTab({ data, loading, reload }: Omit<TabProps, "run">) {
  const router = useRouter();
  const s = useListState<HistorySegment>("all");
  const all = useMemo(() => data?.activity ?? [], [data]);
  const term = s.search.trim().toLowerCase();
  const matching = all.filter((a) => (s.segment === "all" || a.outcome === s.segment) && matches(term, [a.label, a.record, a.detail, a.actor]));
  const rows = matching.slice(s.page * s.pageSize, (s.page + 1) * s.pageSize);

  const columns: ColumnDef<FsmActivityRow>[] = [
    { id: "at", header: "When", cell: ({ row }) => <span className="text-sm whitespace-nowrap tabular-nums">{formatDateTime(row.original.at)}</span> },
    {
      id: "event",
      header: "What",
      cell: ({ row }) => (
        <Identity
          icon={row.original.outcome === "failed" ? <CircleX /> : row.original.outcome === "done" ? <CircleCheck /> : <CircleDashed />}
          title={row.original.label}
          subtitle={row.original.record}
        />
      ),
    },
    { id: "result", header: "Result", cell: ({ row }) => <Pill tone={OUTCOME_TONE[row.original.outcome]}>{OUTCOME_LABEL[row.original.outcome]}</Pill> },
    {
      id: "detail",
      header: "Detail",
      cell: ({ row }) =>
        row.original.detail ? (
          <TruncatedText className={cn("max-w-[360px] text-sm", row.original.outcome === "failed" ? "text-danger" : "")}>{row.original.detail}</TruncatedText>
        ) : (
          muted("—")
        ),
    },
    { id: "by", header: "By", cell: ({ row }) => <span className="text-muted-foreground text-sm whitespace-nowrap">{row.original.actor ?? "—"}</span> },
  ];

  return (
    <Card className="py-0">
      <DataTable
        columns={columns}
        data={rows}
        loading={loading}
        rowCount={matching.length}
        pageSize={s.pageSize}
        currentPage={s.page}
        isPagination
        onPageChange={s.setPage}
        onPageSizeChange={s.setPageSize}
        onGlobalFilterChange={s.setSearch}
        handleRowClick={(row) => row.href && router.push(row.href)}
        toolbar={
          <div>
            <ListToolbar
              search={s.search}
              onSearchChange={s.setSearch}
              placeholder="Search event, record, detail or person…"
              searchLabel="Search the history"
              loading={loading}
              filters={[]}
              pageSize={s.pageSize}
              onPageSizeChange={s.setPageSize}
              onRefresh={reload}
            />
            <div className="px-4 pb-4">
              <PillTabs
                tabs={HISTORY_SEGMENTS.map((seg) => ({ value: seg, label: HISTORY_SEGMENT_LABEL[seg], count: seg === "all" ? all.length : all.filter((a) => a.outcome === seg).length }))}
                value={s.segment}
                onChange={s.setSegment}
              />
            </div>
          </div>
        }
        emptyState={
          <EmptyState
            icon={<Activity />}
            title={all.length ? "Nothing matches" : "Nothing sent to FSM yet"}
            description={all.length ? "No send matches this search and result." : "Every send to Zoho FSM shows here, newest first: what was sent, whether FSM took it, and why not."}
          />
        }
      />
    </Card>
  );
}
