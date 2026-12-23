// Human requests (spec 06.04.01): the pending request is recorded as a step output, then the run
// waits for the matching signal. Nothing stays open while it waits.
import type { DurableSteps } from "../core/durable.mts";
import { ANSWER_EVENT, APPROVAL_EVENT, PENDING_EVENT, PENDING_STEP_PREFIX, type PendingEventData, type PendingRequest } from "../events.mts";
import { parseDuration, timeoutError } from "./limits.mts";

export const DEFAULT_HUMAN_TIMEOUT = "7d";

/**
 * Step emitting PENDING_EVENT. The prefix hides it from run views (they ignore an output without a
 * request), and "/" cannot appear in a step ID, so it never collides with a recorded request.
 */
export const pendingNotifyStep = (stepId: string) => `${PENDING_STEP_PREFIX}notify/${stepId}`;

export async function waitForHuman(options: {
  steps: DurableSteps;
  runId: string;
  stepId: string;
  kind: PendingRequest["kind"];
  message: string;
  timeout?: string | undefined;
  /** End of the run, when the workflow has a timeout. */
  deadline: number | undefined;
  workflowTimeout: string | undefined;
}): Promise<Record<string, any> | null> {
  const { steps, runId, stepId, kind, message, timeout = DEFAULT_HUMAN_TIMEOUT, deadline, workflowTimeout } = options;
  const duration = parseDuration(timeout);
  const request: PendingRequest & { capped: boolean; seconds: number } = await steps.run(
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
  // Always emitted, whatever the configuration, so that replays see the same steps.
  try {
    await steps.emit(pendingNotifyStep(stepId), {
      name: PENDING_EVENT,
      data: { runId, stepId, kind, message: message.slice(0, 1000) } satisfies PendingEventData,
    });
  } catch (error) {
    // A notification is never worth failing the run.
    console.error(`[worker] could not announce the request ${stepId}: ${(error as Error).message}`);
  }
  const data = await steps.waitForSignal(stepId, {
    name: kind === "approval" ? APPROVAL_EVENT : ANSWER_EVENT,
    runId,
    stepId,
    timeoutSeconds: request.seconds,
  });
  if (!data && request.capped) throw timeoutError(workflowTimeout!);
  return data;
}
