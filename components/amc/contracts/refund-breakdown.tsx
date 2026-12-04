"use client";

import { Money } from "@/components/ui/money";
import { proRataRefund } from "@/lib/amc/amendments";

import { formatContractDate } from "./contract-status";

/** What the refund is worked out from: the contract's value and term, and what has come in. */
export interface RefundBasis {
  grandTotal: number;
  received: number;
  startDate: string;
  endDate: string;
}

const aed = (n: number) => n.toLocaleString("en-AE", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const dayBefore = (iso: string) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
};

/*
  How an early termination's refund is worked out (30 Nov 2026, the user:
  "when I tick refund, tell me how it is calculated"), with the same
  function applying uses (proRataRefund): the value of the days served is
  earned; what was received beyond it is refunded; never below zero.
*/
export function RefundBreakdown({ basis, effectiveOn, accepted }: { basis: RefundBasis | null | undefined; effectiveOn: string | null; accepted: boolean }) {
  /* Only once the refund box is ticked (30 Nov 2026, the user): without an accepted reason there is none. */
  if (!basis || !effectiveOn || !accepted) return null;
  const r = proRataRefund({ ...basis, effectiveOn, validReason: true });
  const rows: Array<{ label: string; value: React.ReactNode; sub?: string; strong?: boolean }> = [
    { label: "Contract value", value: <Money value={basis.grandTotal} />, sub: `${formatContractDate(basis.startDate)} – ${formatContractDate(basis.endDate)}, ${r.totalDays} days` },
    {
      label: "Value of the days served",
      value: <Money value={r.earned} />,
      sub: r.servedDays
        ? `${r.servedDays} of ${r.totalDays} days (${formatContractDate(basis.startDate)} – ${formatContractDate(dayBefore(effectiveOn))}): ${aed(basis.grandTotal)} × ${r.servedDays} ÷ ${r.totalDays}`
        : "No day served yet",
    },
    { label: "Received so far", value: <Money value={basis.received} />, sub: "Every instalment payment recorded on the contract" },
    {
      label: "Refund",
      value: <Money value={r.refund} />,
      sub: `Received minus the value of the days served: ${aed(basis.received)} − ${aed(r.earned)} = ${aed(basis.received - r.earned)}${basis.received - r.earned < 0 ? ", so nothing (never below zero)" : ""}`,
      strong: true,
    },
  ];
  return (
    <div className="grid gap-2 rounded-lg border px-3 py-2.5 text-sm">
      <p className="font-medium">How the refund is worked out</p>
      <dl className="grid gap-1.5">
        {rows.map((row) => (
          <div key={row.label} className={`flex items-start justify-between gap-3 ${row.strong ? "border-t pt-1.5" : ""}`}>
            <dt className="min-w-0">
              <span className={row.strong ? "font-medium" : "text-muted-foreground"}>{row.label}</span>
              {row.sub ? <span className="text-muted-foreground block text-xs">{row.sub}</span> : null}
            </dt>
            <dd className={`shrink-0 tabular-nums ${row.strong ? "font-semibold" : "font-medium"}`}>{row.value}</dd>
          </div>
        ))}
      </dl>
      <p className="text-muted-foreground text-xs">Worked out again with the payments on record when it is applied.</p>
    </div>
  );
}
