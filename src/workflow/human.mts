// Human requests (spec 06.04.01): the pending request is recorded as a step output, then the run
// waits for the matching event. Nothing stays open while it waits.
import { NonRetriableError } from "inngest";
import { ANSWER_EVENT, APPROVAL_EVENT, PENDING_STEP_PREFIX, type PendingRequest } from "../events.mts";
import { PENDING_EVENT, pendingNotifyStep, type PendingEventData } from "../notify/events.mts";
import { parseDuration, timeoutError } from "./limits.mts";

export const DEFAULT_HUMAN_TIMEOUT = "7d";

/** Ids are written into the match expression: this set cannot end a quoted string. */
const SAFE_ID = /^[A-Za-z0-9_.:-]+$/;

/** CEL on the awaited event (`async`). */
export function matchExpression(runId: string, stepId: string): string {
  for (const id of [runId, stepId]) {
    if (!SAFE_ID.test(id)) throw new NonRetriableError(`Invalid ID "${id}": use letters, digits, "_", "-", "." and ":".`);
  }
  return `async.data.runId == '${runId}' && async.data.stepId == '${stepId}'`;
}

export async function waitForHuman(options: {
  step: any;
  runId: string;
  stepId: string;
  kind: PendingRequest["kind"];
  message: string;
  timeout?: string | undefined;
  /** End of the run, when the workflow has a timeout. */
  deadline: number | undefined;
  workflowTimeout: string | undefined;
}): Promise<Record<string, any> | null> {
  const { step, runId, stepId, kind, message, timeout = DEFAULT_HUMAN_TIMEOUT, deadline, workflowTimeout } = options;
  const match = matchExpression(runId, stepId);
  const duration = parseDuration(timeout);
  const request: PendingRequest & { capped: boolean; seconds: number } = await step.run(
    `${PENDING_STEP_PREFIX}${stepId}`,
    () => {
      const now = Date.now();
      // The run cannot wait past its own timeout: stop there with that reason.
      const capped = deadline !== undefined && deadline < now + duration;
      const end = capped ? deadline : now + duration;
      return {
        kind, stepId, message,
        expiresAt: new Date(end).toISOString(),
        capped,
        seconds: Math.max(1, Math.ceil((end - now) / 1000)),
      };
    },
  );
  // Always sent, whatever the configuration, so that replays see the same steps.
  try {
    await step.sendEvent(pendingNotifyStep(stepId), {
      name: PENDING_EVENT,
      data: { runId, stepId, kind, message: message.slice(0, 1000) } satisfies PendingEventData,
    });
  } catch (error) {
    // A notification is never worth failing the run.
    console.error(`[worker] could not announce the request ${stepId}: ${(error as Error).message}`);
  }
  const event = await step.waitForEvent(stepId, {
    event: kind === "approval" ? APPROVAL_EVENT : ANSWER_EVENT,
    timeout: `${request.seconds}s`,
    if: match,
  });
  if (!event && request.capped) throw timeoutError(workflowTimeout!);
  return event ? event.data : null;
}
