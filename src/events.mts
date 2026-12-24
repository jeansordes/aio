// Signal names and payloads shared by workflow helpers, the CLI and notifications (specs 06.04.01,
// 07.00.00). Engine-neutral: adapters deliver them as they see fit.

/** Human decision on a pending approval (aio reply approve|reject). */
export const APPROVAL_EVENT = "aio/approval";
export type ApprovalEventData = {
  /** Run id of the waiting run. */
  runId: string;
  /** Step id of the approval inside the run (several approvals may exist in one run). */
  stepId: string;
  decision: "approve" | "reject";
  /** Free text from the human, shown to later steps. */
  comment?: string;
  /** Who decided: user name, "cli", "web"... */
  by: string;
};

/** Human answer to a question (aio reply answer). */
export const ANSWER_EVENT = "aio/answer";
export type AnswerEventData = {
  runId: string;
  stepId: string;
  answer: string;
  by: string;
};

/**
 * Pending human requests are discoverable without a database: helpers record one step
 * output before waiting, named with this prefix, containing a PendingRequest.
 */
export const PENDING_STEP_PREFIX = "aio-pending:";
export type PendingRequest = {
  kind: "approval" | "question";
  stepId: string;
  message: string;
  /** ISO time after which the wait times out, if any. */
  expiresAt?: string;
  /** Reminders planned while nobody replies: one more wait after each. */
  reminders?: number;
};

/** A human request became pending (sent by approve/ask, consumed by notifications). */
export const PENDING_EVENT = "aio/pending";
export type PendingEventData = Pick<PendingRequest, "kind" | "stepId" | "message"> & {
  /** Run id of the waiting run. */
  runId: string;
  /** Number of the reminder; absent the first time. */
  reminder?: number;
};
