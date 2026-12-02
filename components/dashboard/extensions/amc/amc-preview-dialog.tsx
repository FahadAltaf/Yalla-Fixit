"use client";

import { ChevronDown, Download, FileText, FileType, Loader2, X } from "lucide-react";

import { PillTabs } from "@/components/dashboard/shared/kaizen";
import { ActionDialogContent } from "@/components/dashboard/shared/kaizen-states";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

import { submissionToFormData } from "./amc-submission-mapper";
import { savedSettingsFor } from "./amc-document-utils";
import { computeAmcData } from "./amc-pricing";
import { getAmcSettingsDefaults, resolveAmcSettings, type AmcSettings } from "./amc-settings";
import type { AmcComputedData, AmcDocumentType, AmcSubmission } from "./amc-types";
import { AmcDocumentSheet } from "./templates/AmcDocumentSheet";

/**
 * The proposal or the contract, on screen, in a popup.
 *
 * The same sheet the Review step used to show inline -- the on-screen twin
 * of the PDF, built from the same document model -- so it opens at once
 * instead of waiting for a PDF to be laid out page by page. It is the one
 * preview the portal uses: from the Review step, the proposal list and a
 * proposal's own page. The PDF and Word files are one click away in
 * Download.
 */
export function AmcPreviewDialog({
  open,
  onOpenChange,
  title,
  documentType,
  onDocumentTypeChange,
  data,
  onDownload,
  downloading = false,
  contractAvailable = true,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Names what is open: the client, and the proposal number if it has one. */
  title: string;
  documentType: AmcDocumentType;
  onDocumentTypeChange: (documentType: AmcDocumentType) => void;
  data: Record<AmcDocumentType, AmcComputedData>;
  /* draft: a document before the client approved, with a "Draft" watermark on every page (1-2 Dec 2026). */
  onDownload?: (documentType: AmcDocumentType, format: "pdf" | "docx", draft?: boolean) => void;
  downloading?: boolean;
  /**
   * False until the client approves the proposal. The contract can still be
   * opened and read, but only downloads as a draft (2 Dec 2026, the user:
   * "if proposal open then we can download proposal draft, if contract open
   * then we can download contract draft").
   */
  contractAvailable?: boolean;
}) {
  const shown: AmcDocumentType = documentType;
  const label = shown === "proposal" ? "proposal" : contractAvailable ? "contract" : "draft contract";
  /* The final contract exists only once the client approved; before that, a draft of it. */
  const finalFiles = shown === "proposal" || contractAvailable;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* Held open while a download builds, so the file is not lost behind it. */}
      <ActionDialogContent
        busy={downloading}
        // A Close button in the header instead of the corner cross.
        showCloseButton={false}
        className="flex max-h-[92vh] w-[calc(100%-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-5xl"
      >
        {/*
          One row: the title on the left, the document switch, the download
          and Close on the right, centred on each other. Stacked on a phone.
        */}
        <DialogHeader className="flex-col gap-3 border-b px-6 py-4 text-left sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <DialogTitle className="text-lg">{title}</DialogTitle>
            <DialogDescription>
              {contractAvailable
                ? "Exactly what the client receives. Switch between the proposal and the contract."
                : "Exactly what the client receives. The contract is a draft until the client approves the proposal."}
            </DialogDescription>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-3">
            <PillTabs<AmcDocumentType>
              value={documentType}
              onChange={onDocumentTypeChange}
              tabs={[
                { value: "proposal", label: "Proposal" },
                { value: "contract", label: contractAvailable ? "Contract" : "Contract (draft)" },
              ]}
            />
            {onDownload ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button type="button" variant="outline" size="sm" disabled={downloading}>
                    {downloading ? (
                      <Loader2 className="size-4 animate-spin" />
                    ) : (
                      <Download className="size-4" />
                    )}
                    Download {label}
                    <ChevronDown className="size-3.5" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {finalFiles ? (
                    <>
                      <DropdownMenuItem onClick={() => onDownload(shown, "pdf")}>
                        <FileText className="size-4" />
                        PDF
                      </DropdownMenuItem>
                      <DropdownMenuItem onClick={() => onDownload(shown, "docx")}>
                        <FileType className="size-4" />
                        Word (.docx)
                      </DropdownMenuItem>
                    </>
                  ) : null}
                  {/*
                    Before approval, a draft of the document that is open,
                    marked Draft on every page: the proposal's draft on the
                    proposal, the contract's on the contract (1-2 Dec 2026).
                  */}
                  {!contractAvailable && shown === "proposal" ? (
                    <DropdownMenuItem onClick={() => onDownload("proposal", "pdf", true)}>
                      <FileText className="size-4" />
                      Draft proposal (PDF)
                    </DropdownMenuItem>
                  ) : null}
                  {!contractAvailable && shown === "contract" ? (
                    <DropdownMenuItem onClick={() => onDownload("contract", "pdf", true)}>
                      <FileText className="size-4" />
                      Draft contract (PDF)
                    </DropdownMenuItem>
                  ) : null}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
            <DialogClose asChild>
              <Button type="button" variant="outline" size="sm" disabled={downloading}>
                <X className="size-4" />
                Close
              </Button>
            </DialogClose>
          </div>
        </DialogHeader>

        <div className="bg-muted/50 min-h-0 flex-1 overflow-auto">
          <div className="flex items-start justify-center p-6">
            <div className="overflow-hidden rounded bg-white shadow-lg ring-1 ring-black/5">
              <AmcDocumentSheet data={data[shown]} />
            </div>
          </div>
        </div>
      </ActionDialogContent>
    </Dialog>
  );
}

/**
 * Both documents for a saved proposal, with the wording each would be
 * printed with (FR6.4): a document already sent uses the text it was sent
 * with; one not sent yet uses today's AMC Settings -- the same rule the
 * PDF follows, so the preview and the download never disagree.
 */
export function submissionPreviewData(
  submission: AmcSubmission,
  liveSettings?: AmcSettings,
): Record<AmcDocumentType, AmcComputedData> {
  const form = submissionToFormData(submission);
  const build = (type: AmcDocumentType) =>
    computeAmcData(
      form,
      type,
      resolveAmcSettings(liveSettings ?? getAmcSettingsDefaults(), savedSettingsFor(submission, type)),
      type === "contract" ? submission.contract_sent_at : submission.proposal_sent_at,
    );
  return { proposal: build("proposal"), contract: build("contract") };
}

/** A popup title that says which proposal is open. */
export function previewTitle(submission: Pick<AmcSubmission, "customer">): string {
  return [submission.customer.customerName || "Unnamed client", submission.customer.proposalNumber]
    .filter(Boolean)
    .join(" · ");
}
