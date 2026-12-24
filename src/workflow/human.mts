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

/** Reminders of a request are at least this far apart, and at most this many. */
export const MIN_REMIND_MS = 5 * 60_000;
export const MAX_REMINDERS = 20;

/** Wait step of the n-th reminder: a sub-step of the request (`id:...`), like the other helpers'. */
export const reminderWaitStep = (stepId: string, n: number) => `${stepId}:remind-${n}`;

/** Seconds between reminders, or undefined for none; throws on an invalid duration. */
export function remindSeconds(remind: string | false | undefined): number | undefined {
  if (remind === undefined || remind === false) return undefined;
  const ms = parseDuration(remind);
  if (ms < MIN_REMIND_MS) throw new Error(`remind must be at least 5m, got "${remind}".`);
  return Math.ceil(ms / 1000);
}

export async function waitForHuman(options: {
  steps: DurableSteps;
  runId: string;
  stepId: string;
  kind: PendingRequest["kind"];
  message: string;
  timeout?: string | undefined;
  /** Interval of the reminders (`false`: none); undefined takes `defaultRemind`. */
  remind?: string | false | undefined;
  /** notifications.remind of config.yaml, read when the request is recorded. */
  defaultRemind?: () => string | undefined;
  /** End of the run, when the workflow has a timeout. */
  deadline: number | undefined;
  workflowTimeout: string | undefined;
}): Promise<Record<string, any> | null> {
  const { steps, runId, stepId, kind, message, timeout = DEFAULT_HUMAN_TIMEOUT, remind, defaultRemind, deadline, workflowTimeout } = options;
  const duration = parseDuration(timeout);
  // Checked before anything is recorded: a wrong value in the workflow fails at once.
  const asked = remindSeconds(remind);
  // Everything the waits depend on is recorded here, so that every replay makes the same steps.
  const request: PendingRequest & { capped: boolean; seconds: number; remindSeconds?: number } = await steps.run(
    `${PENDING_STEP_PREFIX}${stepId}`,
    () => {
      const now = Date.now();
      // The run cannot wait past its own timeout: stop there with that reason.
      const capped = deadline !== undefined && deadline < now + duration;
      const end = capped ? deadline : now + duration;
      let every = asked;
      if (remind === undefined) {
        try {
          every = remindSeconds(defaultRemind?.());
        } catch {
          // An invalid configuration never fails a run: no reminder.
        }
      }
      return {
        kind, stepId, message,
        expiresAt: new Date(end).toISOString(),
        capped,
        seconds: Math.max(1, Math.ceil((end - now) / 1000)),
        ...(every !== undefined && {
          remindSeconds: every,
          reminders: Math.min(MAX_REMINDERS, Math.ceil(Math.max(1, Math.ceil((end - now) / 1000)) / every) - 1),
        }),
      };
    },
  );
  const announce = async (reminder: number) => {
    // Always emitted, whatever the configuration, so that replays see the same steps.
    try {
      await steps.emit(reminder ? `${pendingNotifyStep(stepId)}:remind-${reminder}` : pendingNotifyStep(stepId), {
        name: PENDING_EVENT,
        data: { runId, stepId, kind, message: message.slice(0, 1000), ...(reminder && { reminder }) } satisfies PendingEventData,
      });
    } catch (error) {
      // A notification is never worth failing the run.
      console.error(`[worker] could not announce the request ${stepId}: ${(error as Error).message}`);
    }
  };
  await announce(0);
  // Without reminders, one wait; with them, waits of `remindSeconds` with a reminder after each.
  const every = request.remindSeconds;
  const reminders = request.reminders ?? 0;
  let data: Record<string, any> | null = null;
  for (let n = 0; n <= reminders; n++) {
    if (n > 0) await announce(n);
    const timeoutSeconds = n < reminders ? every! : request.seconds - n * (every ?? 0);
    data = await steps.waitForSignal(n ? reminderWaitStep(stepId, n) : stepId, {
      name: kind === "approval" ? APPROVAL_EVENT : ANSWER_EVENT,
      runId,
      stepId,
      timeoutSeconds: Math.max(1, timeoutSeconds),
    });
    if (data) break;
  }
  if (!data && request.capped) throw timeoutError(workflowTimeout!);
  return data;
}
