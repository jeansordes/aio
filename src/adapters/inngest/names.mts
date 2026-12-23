// Inngest names used by the adapter only.

/** Inngest app of the worker; the engine prefixes function IDs with it. */
export const APP_ID = "aio";

/** Trigger of a workflow: `aio/run.<project>.<workflow id>`, data = workflow input. */
export const RUN_EVENT_PREFIX = "aio/run.";
export const runEvent = (project: string, workflowId: string) => `${RUN_EVENT_PREFIX}${project}.${workflowId}`;

/** Function ID of the internal notifier: its runs are not workflow runs. */
export const NOTIFY_FUNCTION_ID = "aio/notifications";

/** Inngest stops a run this long after its aio timeout, if the explicit failure did not happen first. */
export const TIMEOUT_GRACE_SECONDS = 60;
