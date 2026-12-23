// Names shared with workflow helpers. PENDING_EVENT belongs to the contract of ../events.mts.
import { PENDING_STEP_PREFIX, type PendingRequest } from "../events.mts";

/** A human request became pending. */
export const PENDING_EVENT = "aio/pending";
export type PendingEventData = Pick<PendingRequest, "kind" | "stepId" | "message"> & {
  /** Inngest run id of the waiting run. */
  runId: string;
};

/**
 * Step sending PENDING_EVENT. The prefix hides it from run views (they ignore an output without a
 * request), and "/" cannot appear in a step ID, so it never collides with a recorded request.
 */
export const pendingNotifyStep = (stepId: string) => `${PENDING_STEP_PREFIX}notify/${stepId}`;

/** Inngest function ID of the notifier: its runs are not workflow runs. */
export const NOTIFY_FUNCTION_ID = "aio/notifications";
