// Durable step port on Inngest step tools (specs 07.00.00, 07.01.00).
import { NonRetriableError, type Inngest } from "inngest";
import { isFatal, type DurableSteps, type Execution, type RunnableWorkflow } from "../../core/durable.mts";
import { runEvent, TIMEOUT_GRACE_SECONDS } from "./names.mts";

/** IDs are written into the match expression: this set cannot end a quoted string. */
const SAFE_ID = /^[A-Za-z0-9_.:-]+$/;

/** CEL on the awaited event (`async`). */
export function matchExpression(runId: string, stepId: string): string {
  for (const id of [runId, stepId]) {
    if (!SAFE_ID.test(id)) throw new NonRetriableError(`Invalid ID "${id}": use letters, digits, "_", "-", "." and ":".`);
  }
  return `async.data.runId == '${runId}' && async.data.stepId == '${stepId}'`;
}

/** An aio fatal error becomes Inngest's own, so the engine does not retry it. */
export function toEngineError(error: unknown): unknown {
  if (!isFatal(error) || error instanceof NonRetriableError) return error;
  return new NonRetriableError((error as Error).message, { cause: error });
}

async function translated<R>(action: () => R | Promise<R>): Promise<R> {
  try {
    return await action();
  } catch (error) {
    throw toEngineError(error);
  }
}

export function durableSteps(step: any): DurableSteps {
  return {
    run: (id, action) => step.run(id, () => translated(action)),
    sleepUntil: (id, until) => step.sleepUntil(id, until),
    async waitForSignal(id, { name, runId, stepId, timeoutSeconds }) {
      const event = await step.waitForEvent(id, { event: name, timeout: `${timeoutSeconds}s`, if: matchExpression(runId, stepId) });
      return event ? (event.data as Record<string, any>) : null;
    },
    async emit(id, event) {
      await step.sendEvent(id, event);
    },
  };
}

/** The execution handed to aio from an Inngest function context. */
export const executionOf = (context: any): Execution => ({
  runId: context.runId,
  attempt: context.attempt,
  input: context.event?.data,
  steps: durableSteps(context.step),
  logger: context.logger,
});

/** One Inngest function per workflow, started by its run event. */
export function workflowFunction(inngest: Inngest.Any, workflow: RunnableWorkflow) {
  const { key, project, id, description, timeoutMs } = workflow;
  return inngest.createFunction(
    {
      id: key,
      name: key,
      ...(description && { description }),
      ...(timeoutMs !== undefined && {
        timeouts: { finish: `${Math.ceil(timeoutMs / 1000) + TIMEOUT_GRACE_SECONDS}s` as `${number}s` },
      }),
      triggers: [{ event: runEvent(project, id) }],
    },
    (context: any) => translated(() => workflow.execute(executionOf(context))),
  );
}
