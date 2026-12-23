// Event names and payloads shared by workflow helpers and the CLI (specs 06.04.01, 06.05.00).

/** Trigger of a workflow: `aio/run.<project>.<workflow id>`, data = workflow input. */
export const runEvent = (project: string, workflowId: string) => `aio/run.${project}.${workflowId}`;

/** Human decision on a pending approval (aio approve / aio reject). */
export const APPROVAL_EVENT = "aio/approval";
export type ApprovalEventData = {
  /** Inngest run id of the waiting run. */
  runId: string;
  /** Step id of the approval inside the run (several approvals may exist in one run). */
  stepId: string;
  decision: "approve" | "reject";
  /** Free text from the human, shown to later steps. */
  comment?: string;
  /** Who decided: user name, "cli", "web"... */
  by: string;
};

/** Human answer to a question (aio answer). */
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
};

/** A human request became pending (sent by approve/ask, consumed by notifications). */
export const PENDING_EVENT = "aio/pending";
export type PendingEventData = Pick<PendingRequest, "kind" | "stepId" | "message"> & {
  /** Inngest run id of the waiting run. */
  runId: string;
};

/** Inngest function ID of the internal notifier: its runs are not workflow runs. */
export const NOTIFY_FUNCTION_ID = "aio/notifications";
