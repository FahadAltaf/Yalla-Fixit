import { amcRest as executeRESTBackend } from "@/lib/amc/http-cache";

/*
  Through the AMC cache (13 Nov 2026): reads asked for at once share one
  request and are answered from memory for a moment. A save drops every
  cached record (a site visit's proposal included), and a settings save the
  stable lists too, but a draft save no longer empties the rarely-changing
  ones (rules, rate card, technicians).
*/

import type {
  AmcDocumentType,
  AmcSubmission,
  AmcSubmissionListResponse,
  AmcPendingApprovalsResponse,
  AmcHistoryEvent,
} from "@/components/dashboard/extensions/amc/amc-types";

export interface AmcSubmissionInput {
  /* No status: transitions belong to amcSubmissionsService.decide. */
  property: AmcSubmission["property"];
  customer: AmcSubmission["customer"];
  document_options: AmcSubmission["document_options"];
  services: AmcSubmission["services"];
  discount_percent: number;
  discount_amount: number;
  final_price: number;
  generated_documents?: AmcDocumentType[];
}

export interface AmcSubmissionUpdateInput extends Partial<AmcSubmissionInput> {
  id: string;
}

/* FR5.1–FR5.3 — the internal approval transitions. */
export type AmcApprovalAction =
  | { action: "submit"; id: string }
  | { action: "approve"; id: string }
  | { action: "send_back"; id: string; reason: string }
  /* Phase 5: an approver rejects at their level (a reason is required). */
  | { action: "reject"; id: string; reason: string };

/* What the ladder did (Phase 5); absent before 20261007150000. */
export type AmcApprovalOutcome =
  | { migrated: true; outcome: "shared_directly" | "covered"; requiredLevel: number; triggers: Array<{ key: string; level: number; detail: string }> }
  | { migrated: true; outcome: "pending"; requiredLevel: number; levelName: string; triggers: Array<{ key: string; level: number; detail: string }> }
  | { handled: true; status: string; nextLevelName: string | null };

/* FR5.4 / FR5.6 — send to the client, or mint the link to send by hand. */
export type AmcSendInput = {
  id: string;
  document: "proposal" | "contract";
  deliver: "email" | "link" | "whatsapp";
  /* The address confirmed in the send dialog. */
  to?: string;
  /* Phase 5: the contacts it goes to (emails, or phone numbers for WhatsApp), and whether to copy the owner. */
  recipients?: Array<{ name: string; address: string }>;
  cc_owner?: boolean;
  /* The document as a PDF, attached to the email. */
  pdf_base64?: string;
  pdf_filename?: string;
  /* 2 Dec 2026: the checks and Zoho FSM's proposal number, nothing sent. */
  number_only?: boolean;
};

export interface AmcSendResult {
  submission: AmcSubmission;
  link: string;
  emailed: boolean;
  /* Set when the document was marked sent and the link is valid but the
     email did not go — the team needs to know to copy the link. */
  warning?: string;
  /* WhatsApp (Phase 5): the prepared text and a wa.me link per contact. */
  message?: string;
  messages?: Array<{ name: string; address: string; text: string; url: string | null }>;
}

export const amcSubmissionsService = {
  send: async (input: AmcSendInput): Promise<AmcSendResult> =>
    executeRESTBackend<AmcSendResult>("/api/amc-submissions/send", {
      method: "POST",
      body: input as unknown as Record<string, unknown>,
    }),

  /* The proposal's number from Zoho FSM before it is shared (2 Dec 2026); changed when it took a new one. */
  proposalNumber: async (input: Pick<AmcSendInput, "id" | "deliver">): Promise<{ proposal_number: string | null; changed: boolean }> =>
    executeRESTBackend<{ proposal_number: string | null; changed: boolean }>("/api/amc-submissions/send", {
      method: "POST",
      body: { ...input, document: "proposal", number_only: true } as unknown as Record<string, unknown>,
    }),

  decide: async (
    input: AmcApprovalAction,
  ): Promise<{ submission: AmcSubmission; outcome?: AmcApprovalOutcome; warning?: string }> =>
    /* warning: on submit, something worth knowing that did not stop it (BRD 5.2: a commercial proposal without its site visit). */
    executeRESTBackend<{ submission: AmcSubmission; outcome?: AmcApprovalOutcome; warning?: string }>(
      "/api/amc-submissions/approval",
      { method: "POST", body: input as unknown as Record<string, unknown> },
    ),

  /* One page of the proposals list, filtered and searched on the server. */
  listSubmissions: async (filters: {
    status?: string;
    scope?: "all" | "mine" | "others";
    search?: string;
    page: number;
    pageSize: number;
  }): Promise<AmcSubmissionListResponse> => {
    return executeRESTBackend<AmcSubmissionListResponse>(
      "/api/amc-submissions",
      {
        method: "GET",
        params: {
          ...(filters.status && filters.status !== "all" ? { status: filters.status } : {}),
          ...(filters.scope && filters.scope !== "all" ? { scope: filters.scope } : {}),
          ...(filters.search ? { search: filters.search } : {}),
          page: String(filters.page),
          pageSize: String(filters.pageSize),
        },
      },
    );
  },

  /* The approver's queue, for the header bell. Never throws for someone
     without AMC access: they get an empty queue. */
  listPendingApprovals: async (): Promise<AmcPendingApprovalsResponse> => {
    return executeRESTBackend<AmcPendingApprovalsResponse>(
      "/api/amc-submissions/pending-approvals",
      { method: "GET" },
    );
  },

  /* Every step a submission has been through, oldest first. */
  getHistory: async (id: string): Promise<{ events: AmcHistoryEvent[] }> =>
    executeRESTBackend<{ events: AmcHistoryEvent[] }>(
      `/api/amc-submissions/history?id=${encodeURIComponent(id)}`,
      { method: "GET" },
    ),

  getSubmission: async (id: string): Promise<AmcSubmission> => {
    return executeRESTBackend<AmcSubmission>("/api/amc-submissions", {
      method: "GET",
      params: { id },
    });
  },

  createSubmission: async (
    data: AmcSubmissionInput,
  ): Promise<AmcSubmission> => {
    return executeRESTBackend<AmcSubmission>("/api/amc-submissions", {
      method: "POST",
      body: data as unknown as Record<string, unknown>,
    });
  },

  /* Administrators only; the server checks. */
  deleteSubmission: async (id: string): Promise<{ deleted: true; id: string }> =>
    executeRESTBackend<{ deleted: true; id: string }>("/api/amc-submissions", {
      method: "DELETE",
      params: { id },
    }),

  updateSubmission: async (
    data: AmcSubmissionUpdateInput,
  ): Promise<AmcSubmission> => {
    return executeRESTBackend<AmcSubmission>("/api/amc-submissions", {
      method: "PUT",
      body: data as unknown as Record<string, unknown>,
    });
  },
};
