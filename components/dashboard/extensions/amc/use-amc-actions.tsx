"use client";

import { useRef, useState } from "react";
import { Copy, MessageCircle, Undo2, XCircle } from "lucide-react";
import { saveAs } from "file-saver";
import { toast } from "sonner";

import {
  ActionDialogContent,
  SubmitButton,
  useConfirm,
} from "@/components/dashboard/shared/kaizen-states";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { amcSettingsService, amcSubmissionsService } from "@/modules/amc-submissions";

import { buildAmcPdfFromSubmission, savedSettingsFor } from "./amc-document-utils";
import { contractVisible } from "@/lib/amc/workflow";
import { AmcPreviewDialog, previewTitle, submissionPreviewData } from "./amc-preview-dialog";
import { AMC_DECISION_MADE } from "./amc-approval-notice";
import { AmcLinkDialog } from "./amc-link-dialog";
import { AmcSendDialog, shareChannelFor, type AmcSendChoice, type AmcSendDeliver, type AmcSendRequest } from "./amc-send-dialog";
import type { AmcSettings } from "./amc-settings";
import type { AmcDocumentType, AmcSubmission } from "./amc-types";

/* The PDF as base64, for the email attachment. */
function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? "");
      resolve(result.slice(result.indexOf(",") + 1));
    };
    reader.onerror = () => reject(reader.error ?? new Error("Couldn't read the PDF."));
    reader.readAsDataURL(blob);
  });
}

function getErrorMessage(error: unknown, fallback: string) {
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

/* A document not sent yet renders with the current settings; a sent one
   uses the text it was sent with (FR6.4). Loaded only when needed. */
async function settingsFor(
  submission: AmcSubmission,
  documentType: AmcDocumentType,
): Promise<AmcSettings | undefined> {
  if (savedSettingsFor(submission, documentType)) return undefined;
  return (await amcSettingsService.getSettings().catch(() => null))?.settings;
}

/**
 * Everything that can be DONE to an AMC proposal: approve it, send it back
 * with a reason, email it or copy its link, download it, view it.
 *
 * The list's row menu and the proposal's own page offer the same actions,
 * and they used to live inside the list alone. They are here now so both
 * run the same code: a proposal approved from its page behaves exactly as
 * one approved from the list.
 *
 * `onChanged` runs after anything that changes the proposal on the server
 * (a decision, a send), so the caller can read it again.
 */
export function useAmcActions({ onChanged }: { onChanged: () => void | Promise<void> }) {
  const [sendBackFor, setSendBackFor] = useState<AmcSubmission | null>(null);
  const [sendBackReason, setSendBackReason] = useState("");
  /* Phase 5: reject at the approver's level (a reason is required), and the prepared WhatsApp messages. */
  const [rejectFor, setRejectFor] = useState<AmcSubmission | null>(null);
  const [rejectReason, setRejectReason] = useState("");
  const [whatsapp, setWhatsapp] = useState<{ text: string; messages: Array<{ name: string; address: string; url: string | null }> } | null>(null);
  const [deciding, setDeciding] = useState(false);
  const [sendingId, setSendingId] = useState<string | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [viewingKey, setViewingKey] = useState<string | null>(null);
  /* Email always asks first (check the address); Copy link asks only when
     a link already exists, since a new one stops the old one working. */
  const [sendRequest, setSendRequest] = useState<AmcSendRequest | null>(null);
  const { confirm, dialog: confirmDialog } = useConfirm();
  /* The on-screen preview: which proposal, which document, and the
     settings a not-yet-sent document is worded with. */
  const [preview, setPreview] = useState<{
    submission: AmcSubmission;
    documentType: AmcDocumentType;
    settings?: AmcSettings;
  } | null>(null);
  /* Kept apart from `preview`, so the document stays on screen while the
     dialog animates closed instead of vanishing under it. */
  const [previewOpen, setPreviewOpen] = useState(false);
  /*
    The link just minted, kept on screen.

    It used to go to the clipboard and announce itself in a toast that
    faded: paste into the wrong window and the only way back was to mint
    another one, which stops the one already sent working.
  */
  const [issuedLink, setIssuedLink] = useState<{ label: string; url: string } | null>(null);

  /*
    FR5.2 — approve, or send back with a reason. The caller re-reads rather
    than patching in place: a decision changes which proposals the caller
    can see at all (FR3.2).
  */
  const decide = async (
    submission: AmcSubmission,
    action: "approve" | "send_back" | "reject",
    reason?: string,
  ) => {
    let next: string | null = null;
    /* The decision itself, whichever way it goes. */
    const run = async () => {
      setDeciding(true);
      try {
        const { outcome } = await amcSubmissionsService.decide(
          action === "approve"
            ? { action: "approve", id: submission.id }
            : { action, id: submission.id, reason: reason ?? "" },
        );
        next = outcome && "handled" in outcome ? outcome.nextLevelName : null;
        setSendBackFor(null);
        setSendBackReason("");
        setRejectFor(null);
        setRejectReason("");
        window.dispatchEvent(new Event(AMC_DECISION_MADE));
        await onChanged();
      } finally {
        setDeciding(false);
      }
    };

    /*
      Approving asks first, and the dialog does the approving: it stays
      open until the list has been read again, so the row is already gone
      from the queue by the time it closes.

      Send back has asked already, in its own dialog with the reason on
      it, which stays open the same way while this runs.
    */
    if (action === "approve") {
      /*
        Only the proposal's owner sends it to the client, so approving
        somebody else's says who does rather than promising a Send button
        the approver will not have.
      */
      const sender =
        submission.is_own === false ? (submission.owner_name || "The owner") : null;
      /* A level before the last moves it on, not to the client (24 Nov 2026). */
      const ladder = submission.approval_deciders?.progress ?? null;
      const moreLevels = ladder?.nextLevelName ?? null;
      const name = `${submission.customer.customerName || "This proposal"}${submission.customer.proposalNumber ? ` (${submission.customer.proposalNumber})` : ""}`;
      const done = await confirm({
        title: moreLevels ? `Approve at ${submission.approval_deciders?.levelName ?? "this level"}?` : "Approve this proposal?",
        description: moreLevels
          ? `${name} is approved at ${submission.approval_deciders?.levelName ?? "this level"} and then goes to ${moreLevels}, who approve it before it can be sent to the client.`
          : `${name} will be approved and can then be sent to the client${sender ? ` by ${sender}` : ""}. It can't be edited after this.`,
        confirmText: "Approve",
        action: run,
      });
      if (done) {
        toast.success(
          next
            ? `Approved at your level. It now waits for ${next}.`
            : sender
              ? `Approved. ${sender} can now send it to the client.`
              : "Approved. You can now send it to the client.",
        );
      }
      return;
    }

    try {
      await run();
      toast.success(action === "reject" ? "Rejected. The owner sees your reason." : "Sent back to the owner with your note.");
    } catch (error) {
      console.error(error);
      toast.error(getErrorMessage(error, "Couldn't send this proposal back."));
    }
  };

  /*
    FR5.4 / FR5.6 — send the document, or take the link to send over
    WhatsApp. Both mint a token and advance the status; only the delivery
    differs.
  */
  /*
    The proposal with its document content.

    The list carries what the table draws, not the services, the price
    list or the settings each document was worded with -- four JSON blobs
    per row, for a screen that shows a name and a price. The three things
    that need them fetch the one proposal they are working on, and it is
    remembered for the rest of the session so opening the preview and then
    downloading it does not ask twice.
  */
  const fullCache = useRef(new Map<string, AmcSubmission>());
  const withDocument = async (submission: AmcSubmission): Promise<AmcSubmission> => {
    if (submission.services.length > 0 || submission.document_options) return submission;
    const cached = fullCache.current.get(submission.id);
    if (cached) return cached;
    const full = await amcSubmissionsService.getSubmission(submission.id);
    fullCache.current.set(submission.id, full);
    return full;
  };

  const send = async (
    listRow: AmcSubmission,
    document: "proposal" | "contract",
    choice: AmcSendChoice,
  ) => {
    const { deliver, to } = choice;
    setSendingId(listRow.id);
    const label = document === "proposal" ? "proposal" : "contract";
    /* One toast from start to finish: building the link or sending the
       email takes a moment, and a click with no feedback gets repeated. */
    const working =
      deliver === "link"
        ? `Creating the ${label} link…`
        : deliver === "whatsapp"
          ? "Preparing the WhatsApp message…"
          : `Emailing the ${label} to the client…`;
    const toastId = toast.loading(working);
    try {
      /*
        The proposal's number from Zoho FSM first (2 Dec 2026): on its first
        share it takes FSM's estimate number, so the PDF and the message
        carry the number the client keeps. Off, nothing changes.
      */
      let renumbered = false;
      if (document === "proposal") {
        toast.loading("Getting the proposal number from Zoho FSM…", { id: toastId });
        renumbered = (await amcSubmissionsService.proposalNumber({ id: listRow.id, deliver })).changed;
        toast.loading(working, { id: toastId });
      }
      /* Renumbered: read again, since the row and the cached copy carry the portal number. */
      const submission = renumbered ? await amcSubmissionsService.getSubmission(listRow.id) : await withDocument(listRow);
      if (renumbered) fullCache.current.set(listRow.id, submission);
      /* Email carries the PDF, built with the text it will be sent with. */
      let pdf: { pdf_base64: string; pdf_filename: string } | undefined;
      if (deliver === "email") {
        toast.loading(`Preparing the ${label} PDF…`, { id: toastId });
        const built = await buildAmcPdfFromSubmission(
          submission,
          document,
          await settingsFor(submission, document),
        );
        pdf = { pdf_base64: await blobToBase64(built.blob), pdf_filename: built.filename };
        toast.loading(`Emailing the ${label} to the client…`, { id: toastId });
      }
      const result = await amcSubmissionsService.send({
        id: submission.id,
        document,
        deliver,
        to,
        ...(choice.recipients ? { recipients: choice.recipients, cc_owner: choice.ccOwner ?? true } : {}),
        ...pdf,
      });
      setSendRequest(null);

      if (deliver === "whatsapp") {
        /* Prepared, not sent: the owner sends it from WhatsApp (BRD 5.6). */
        setWhatsapp({ text: result.message ?? result.link, messages: result.messages ?? [] });
        toast.success("Message ready. Open WhatsApp to send it.", { id: toastId });
      } else if (deliver === "link") {
        /* Copied for the common case, and shown either way. */
        const copied = await navigator.clipboard
          .writeText(result.link)
          .then(() => true)
          .catch(() => false);
        setIssuedLink({ label, url: result.link });
        toast.success(
          copied
            ? "Link copied, and shown below to copy again."
            : "Link ready. Copy it from the panel on screen.",
          { id: toastId },
        );
      } else if (result.warning) {
        toast.warning(result.warning, { id: toastId });
      } else {
        toast.success(
          document === "proposal"
            ? "Proposal emailed to the client."
            : "Contract emailed to the client.",
          { id: toastId },
        );
      }
      await onChanged();
    } catch (error) {
      console.error(error);
      toast.error(getErrorMessage(error, "Couldn't send this document."), { id: toastId });
    } finally {
      setSendingId(null);
    }
  };

  /* A proposal or contract as PDF or Word, with a toast while it builds. */
  const download = async (
    listRow: AmcSubmission,
    documentType: AmcDocumentType,
    fileFormat: "pdf" | "docx",
    draft = false,
  ) => {
    const label = `${draft ? "draft " : ""}${documentType === "proposal" ? "proposal" : "contract"}`;
    setDownloadingId(listRow.id);
    const toastId = toast.loading(
      `Preparing the ${label} (${fileFormat === "pdf" ? "PDF" : "Word"})…`,
    );
    try {
      // The document's own content, which the list row does not carry.
      const submission = await withDocument(listRow);
      const { blob, filename } = await buildAmcPdfFromSubmission(
        submission,
        documentType,
        await settingsFor(submission, documentType),
        fileFormat,
        draft ? "DRAFT" : undefined,
      );
      saveAs(blob, filename);
      toast.success(`Downloaded ${filename}`, { id: toastId });
    } catch (error) {
      console.error(error);
      toast.error(getErrorMessage(error, `Couldn't download the ${label}.`), { id: toastId });
    } finally {
      setDownloadingId(null);
    }
  };

  /*
    The document, on screen, in the preview popup -- not a PDF. It opens at
    once; the PDF and Word files are in its Download menu. A document not
    sent yet needs today's AMC Settings for its wording, loaded first.
  */
  const view = async (listRow: AmcSubmission, documentType: AmcDocumentType) => {
    setViewingKey(`${listRow.id}:${documentType}`);
    try {
      const submission = await withDocument(listRow);
      const needsLive =
        !savedSettingsFor(submission, "proposal") || !savedSettingsFor(submission, "contract");
      const settings = needsLive
        ? (await amcSettingsService.getSettings().catch(() => null))?.settings
        : undefined;
      setPreview({ submission, documentType, settings });
      setPreviewOpen(true);
    } finally {
      setViewingKey(null);
    }
  };

  const closeSendBack = () => {
    setSendBackFor(null);
    setSendBackReason("");
  };

  /* Every dialog the actions can open, rendered once by the caller. */
  const dialogs = (
    <>
      {confirmDialog}
      <AmcLinkDialog
        link={issuedLink}
        onClose={() => setIssuedLink(null)}
      />
      {preview ? (
        <AmcPreviewDialog
          open={previewOpen}
          onOpenChange={setPreviewOpen}
          title={previewTitle(preview.submission)}
          documentType={preview.documentType}
          onDocumentTypeChange={(documentType) =>
            setPreview((current) => (current ? { ...current, documentType } : current))
          }
          data={submissionPreviewData(preview.submission, preview.settings)}
          contractAvailable={contractVisible(preview.submission.status)}
          downloading={downloadingId === preview.submission.id}
          onDownload={(documentType, format, draft) =>
            void download(preview.submission, documentType, format, draft)
          }
        />
      ) : null}
      <AmcSendDialog
        key={
          sendRequest
            ? `${sendRequest.submission.id}:${sendRequest.document}:${sendRequest.deliver}`
            : "closed"
        }
        request={sendRequest}
        pending={Boolean(sendRequest) && sendingId === sendRequest?.submission.id}
        onCancel={() => setSendRequest(null)}
        onConfirm={(request, choice) => void send(request.submission, request.document, choice)}
      />
      <Dialog open={Boolean(whatsapp)} onOpenChange={(open) => !open && setWhatsapp(null)}>
        {/* Prepared already: nothing runs from here, so it never blocks closing. */}
        <ActionDialogContent busy={false} className="max-h-[88vh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Send on WhatsApp</DialogTitle>
            <DialogDescription>
              The proposal is marked as shared and the link is live. Open WhatsApp for each contact and press send.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-4 py-2">
            <p className="bg-muted/40 rounded-md border p-3 text-sm whitespace-pre-wrap">{whatsapp?.text}</p>
            <ul className="grid gap-2">
              {(whatsapp?.messages ?? []).map((m) => (
                <li key={m.address} className="flex items-center justify-between gap-2 text-sm">
                  <span className="min-w-0 truncate">
                    {m.name ? <span className="font-medium">{m.name} · </span> : null}
                    {m.address}
                  </span>
                  {m.url ? (
                    <Button asChild size="sm">
                      <a href={m.url} target="_blank" rel="noopener noreferrer">
                        <MessageCircle className="size-4" />
                        Open WhatsApp
                      </a>
                    </Button>
                  ) : (
                    <span className="text-muted-foreground text-xs">Not a mobile number</span>
                  )}
                </li>
              ))}
            </ul>
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() =>
                void navigator.clipboard.writeText(whatsapp?.text ?? "").then(
                  () => toast.success("Message copied"),
                  () => toast.error("Couldn't copy the message"),
                )
              }
            >
              <Copy className="size-4" />
              Copy message
            </Button>
            <Button onClick={() => setWhatsapp(null)}>Done</Button>
          </DialogFooter>
        </ActionDialogContent>
      </Dialog>
      <Dialog open={Boolean(rejectFor)} onOpenChange={(open) => !open && !deciding && setRejectFor(null)}>
        <ActionDialogContent busy={deciding} className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Reject this proposal</DialogTitle>
            <DialogDescription>
              It goes back to the owner with your reason and the rest of the approval ladder is cancelled. Nothing goes to the client.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-2 py-2">
            <Label htmlFor="amc-reject-reason">Why?</Label>
            <Textarea
              id="amc-reject-reason"
              rows={4}
              value={rejectReason}
              onChange={(event) => setRejectReason(event.target.value)}
              placeholder="e.g. A 30% discount is outside what we can offer on this scope."
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRejectFor(null)} disabled={deciding}>
              Cancel
            </Button>
            <SubmitButton
              variant="destructive"
              onClick={() => rejectFor && void decide(rejectFor, "reject", rejectReason.trim())}
              disabled={rejectReason.trim().length === 0}
              pending={deciding}
              pendingLabel="Rejecting…"
              icon={<XCircle className="size-4" />}
            >
              Reject
            </SubmitButton>
          </DialogFooter>
        </ActionDialogContent>
      </Dialog>
      <Dialog open={Boolean(sendBackFor)} onOpenChange={(open) => !open && closeSendBack()}>
        <ActionDialogContent busy={deciding} className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Send back for changes</DialogTitle>
            <DialogDescription>
              The owner sees your note on their submission, makes the changes and resubmits.
              Nothing goes to the client.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-2 py-2">
            <Label htmlFor="amc-send-back-reason">What needs changing?</Label>
            <Textarea
              id="amc-send-back-reason"
              rows={4}
              value={sendBackReason}
              onChange={(event) => setSendBackReason(event.target.value)}
              placeholder="e.g. The AC PPM frequency should be 4 visits, not 2."
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={closeSendBack} disabled={deciding}>
              Cancel
            </Button>
            {/* FR5.2 requires a reason, so the action stays disabled until
                there is one rather than failing on the server. */}
            <SubmitButton
              onClick={() =>
                sendBackFor && void decide(sendBackFor, "send_back", sendBackReason.trim())
              }
              disabled={sendBackReason.trim().length === 0}
              pending={deciding}
              pendingLabel="Sending back…"
              icon={<Undo2 className="size-4" />}
            >
              Send back
            </SubmitButton>
          </DialogFooter>
        </ActionDialogContent>
      </Dialog>
    </>
  );

  return {
    dialogs,
    approve: (submission: AmcSubmission) => void decide(submission, "approve"),
    sendBack: (submission: AmcSubmission) => setSendBackFor(submission),
    reject: (submission: AmcSubmission) => setRejectFor(submission),
    requestSend: (
      submission: AmcSubmission,
      document: "proposal" | "contract",
      deliver: AmcSendDeliver,
    ) => setSendRequest({ submission, document, deliver }),
    /* Phase 5: share a proposal on its category's default channel (WhatsApp residential, email commercial). */
    share: (submission: AmcSubmission) => setSendRequest({ submission, document: "proposal", deliver: shareChannelFor(submission) }),
    download: (submission: AmcSubmission, documentType: AmcDocumentType, format: "pdf" | "docx") =>
      void download(submission, documentType, format),
    view: (submission: AmcSubmission, documentType: AmcDocumentType) =>
      void view(submission, documentType),
    deciding,
    sendingId,
    downloadingId,
    viewingKey,
  };
}
