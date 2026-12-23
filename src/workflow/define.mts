// workflow() and the per-run helpers (specs 06.01.00 to 06.01.02).
import { join } from "node:path";
import { NonRetriableError, type Inngest } from "inngest";
import { createFakeHarness } from "../harness/index.mts";
import { beginAttempt } from "./interrupted.mts";
import {
  createCounter,
  DEFAULT_MAX_INVOCATIONS,
  LimitError,
  parseDuration,
  TIMEOUT_GRACE_SECONDS,
  timeoutError,
  type Invocation,
} from "./limits.mts";
import type { AioContext, InputSchema, Workflow, WorkflowContext, WorkflowOptions } from "./types.mts";

const ID = /^[A-Za-z0-9_-]+$/;

export type WorkflowDefinition = {
  /** Workflow ID as written in the file. */
  id: string;
  /** Inngest function ID, prefixed with the project. */
  functionId: string;
  /** Event that starts a run. */
  event: string;
  project: string;
  description: string | undefined;
  /** Throws on invalid input. For callers to check before sending the event. */
  validate(input: unknown): unknown;
};

const definitions = new WeakMap<object, WorkflowDefinition>();

export const definitionOf = (workflow: unknown): WorkflowDefinition | undefined =>
  typeof workflow === "object" && workflow !== null ? definitions.get(workflow) : undefined;

export const eventName = (project: string, id: string) => `aio/run.${project}.${id}`;

export function validateInput<T>(schema: InputSchema<T> | undefined, input: unknown): T {
  if (!schema) return input as T;
  try {
    return typeof schema === "function" ? schema(input) : schema.parse(input);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new NonRetriableError(`Invalid workflow input: ${message}`, { cause: error });
  }
}

export type AioContextOptions = {
  inngest: Inngest.Any;
  project: string;
  root: string;
  /** Data directory, where interrupted step markers are kept. */
  dataDir: string;
};

export function createAioContext({ inngest, project, root, dataDir }: AioContextOptions): AioContext {
  const markers = join(dataDir, "attempts");

  function workflow<T>(id: string, options: WorkflowOptions<T>, handler: (context: WorkflowContext<T>) => unknown): Workflow {
    if (typeof id !== "string" || !ID.test(id)) {
      throw new Error(`Invalid workflow ID "${id}": use letters, digits, "-" and "_".`);
    }
    const max = options.maxInvocations ?? DEFAULT_MAX_INVOCATIONS;
    if (!Number.isInteger(max) || max < 0) throw new Error(`Workflow "${id}": maxInvocations must be a whole number.`);
    const timeoutMs = options.timeout === undefined ? undefined : parseDuration(options.timeout);
    const functionId = `${project}/${id}`;
    const event = eventName(project, id);

    const run = async (context: any) => {
      const input = validateInput(options.input, context.event.data);
      const { step, runId, attempt } = context;
      const counter = createCounter(max);
      let deadline: number | undefined;
      if (timeoutMs !== undefined) {
        deadline = (await step.run("aio-run-start", () => Date.now())) + timeoutMs;
        if (Date.now() > deadline!) throw timeoutError(options.timeout!);
      }

      const invoke: WorkflowContext["invoke"] = async (stepId, action) => {
        if (deadline !== undefined && Date.now() > deadline) throw timeoutError(options.timeout!);
        counter.reserve();
        let result: Invocation<any>;
        try {
          result = await step.run(stepId, async () => {
            // Inngest resets the attempt number after each successful step: it counts this step's retries.
            const tries: number = (context.attempt as number) + 1;
            counter.checkRetry(context.attempt);
            const signal = deadline === undefined ? undefined : AbortSignal.timeout(Math.max(0, deadline - Date.now()));
            try {
              return { value: await action({ attempt: context.attempt, signal }), tries };
            } catch (error) {
              if (signal?.aborted) throw timeoutError(options.timeout!);
              throw error;
            }
          });
        } catch (error) {
          // A step error crosses the engine as data: restore the explicit, final reason.
          const message = (error as Error)?.message ?? "";
          if (message.startsWith("aio run limit:")) throw new LimitError(message.slice("aio run limit: ".length));
          throw error;
        }
        counter.settle(result.tries);
        return result.value;
      };

      const agentStep: WorkflowContext["agentStep"] = (stepId, harness, agentOptions) =>
        invoke(stepId, async ({ attempt: retry, signal }) => {
          const session = beginAttempt({
            markers,
            runId,
            stepId,
            attempt: retry,
            prompt: agentOptions.prompt,
            harness: harness.id,
            model: agentOptions.model,
          });
          const result = await harness.run({
            ...agentOptions,
            cwd: agentOptions.cwd ?? root,
            prompt: session.prompt,
            attempt: session.context,
            ...(signal && { signal }),
          });
          session.done();
          return result;
        });

      return handler({
        input,
        step,
        event: context.event,
        runId,
        attempt,
        logger: context.logger,
        invoke,
        agentStep,
      });
    };

    const fn = inngest.createFunction(
      {
        id: functionId,
        name: functionId,
        ...(options.description && { description: options.description }),
        ...(timeoutMs !== undefined && {
          timeouts: { finish: `${Math.ceil(timeoutMs / 1000) + TIMEOUT_GRACE_SECONDS}s` as `${number}s` },
        }),
        triggers: [{ event }],
      },
      run,
    );
    definitions.set(fn, {
      id,
      functionId,
      event,
      project,
      description: options.description,
      validate: (input) => validateInput(options.input, input),
    });
    return fn;
  }

  return { project, root, workflow, createFakeHarness };
}
