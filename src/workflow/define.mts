// workflow() and the per-run helpers (specs 06.01.00 to 06.01.02).
import { join, resolve } from "node:path";
import { NonRetriableError, type Inngest } from "inngest";
import { createFakeHarness, type Harness, type HarnessResult } from "../harness/index.mts";
import { summarizeResult, withEventLog } from "../logs/index.mts";
import { decideExhaustion, type ExhaustionDecision } from "../profiles/exhaustion.mts";
import { ProfileConfigError } from "../profiles/config.mts";
import { ProfileExhaustedError, type ProfileAttempt } from "../profiles/harness.mts";
import {
  childEnv,
  createAgents,
  createProfileSource,
  DEFAULT_ACTION_PROFILE,
  DEFAULT_MAX_WAITS,
  DEFAULT_VALIDATOR_PROFILE,
  recordAttempts,
  type ProfileSource,
} from "./agents.mts";
import { waitForHuman } from "./human.mts";
import { beginAttempt, INTERRUPTED_NOTICE } from "./interrupted.mts";
import {
  createCounter,
  DEFAULT_MAX_INVOCATIONS,
  LimitError,
  parseDuration,
  TIMEOUT_GRACE_SECONDS,
  timeoutError,
  type Invocation,
} from "./limits.mts";
import { runScript } from "./script.mts";
import type {
  AgentOptions,
  AgentResult,
  AgentStepOptions,
  AioContext,
  InputSchema,
  InvocationContext,
  Workflow,
  WorkflowContext,
  WorkflowOptions,
} from "./types.mts";
import { checkValidation, VALIDATION_SCHEMA, validationPrompt } from "./validate.mts";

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
  /** Data directory, where interrupted step markers and agent event logs are kept. */
  dataDir: string;
  /** Environment of agents and scripts, and where the profiles are found. */
  env?: NodeJS.ProcessEnv;
  /** Shared by the projects of a worker, so the profiles are loaded once. */
  profiles?: ProfileSource;
};

/** What an `agent` step stores when it did not fail: a result, or what to do about the quota. */
type AgentOutcome =
  | { done: AgentResult }
  | { exhausted: { decision: "sleep"; until: string } | { decision: "fail"; reason: string }; partial: boolean };

export function createAioContext(settings: AioContextOptions): AioContext {
  const { inngest, project, root, dataDir, env = process.env, profiles = createProfileSource(env) } = settings;
  const markers = join(dataDir, "attempts");
  const agents = createAgents({ env, profiles });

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

      /** One agent session inside a step, with the interrupted step notice. */
      const session = async (
        stepId: string,
        harness: Harness,
        sessionOptions: AgentStepOptions,
        { attempt: retry, signal }: InvocationContext,
        wrap: (harness: Harness, attempt: number) => Harness = (h) => h,
      ): Promise<HarnessResult> => {
        const attempted = beginAttempt({
          markers,
          runId,
          stepId,
          attempt: retry,
          prompt: sessionOptions.prompt,
          harness: harness.id,
          model: sessionOptions.model,
        });
        try {
          const result = await wrap(harness, attempted.context.number).run({
            ...sessionOptions,
            cwd: sessionOptions.cwd ?? root,
            // A read-only session cannot have left files half done.
            prompt: sessionOptions.permissionMode === "read-only" ? sessionOptions.prompt : attempted.prompt,
            attempt: attempted.context,
            ...(signal && { signal }),
          });
          attempted.done();
          return result;
        } catch (error) {
          // The step ends normally on exhaustion: nothing was interrupted.
          if (error instanceof ProfileExhaustedError) attempted.done();
          throw error;
        }
      };

      const agentStep: WorkflowContext["agentStep"] = (stepId, harness, agentOptions) =>
        invoke(stepId, (invocation) => session(stepId, harness, agentOptions, invocation));

      // Inngest numbers repeated step IDs: log files need the same distinction.
      const used = new Map<string, number>();

      const agent = async (
        stepId: string,
        profile: string | undefined,
        prompt: string,
        agentOptions: AgentOptions = {},
        check?: (output: unknown) => void,
      ): Promise<AgentResult> => {
        const name = profile ?? DEFAULT_ACTION_PROFILE;
        const { permissionMode = "edit", outputSchema, cwd, maxWaits = DEFAULT_MAX_WAITS } = agentOptions;
        const repeat = used.get(stepId) ?? 0;
        used.set(stepId, repeat + 1);
        const logId = repeat ? `${stepId}#${repeat}` : stepId;
        let partial = false;

        for (let waits = 0; ; waits++) {
          const suffix = waits ? `:retry-${waits}` : "";
          const logStep = `${logId}${suffix}`;
          const outcome = await invoke<AgentOutcome>(`${stepId}${suffix}`, async (invocation) => {
            let harness;
            try {
              harness = agents.profileHarness(runId, name);
            } catch (error) {
              if (error instanceof ProfileConfigError) throw new NonRetriableError(error.message, { cause: error });
              throw error;
            }
            let attempts: ProfileAttempt[] = [];
            let number = 1;
            try {
              const result = await session(
                logStep,
                recordAttempts(harness, (seen) => (attempts = seen)),
                {
                  prompt: partial ? `${INTERRUPTED_NOTICE}\n\n${prompt}` : prompt,
                  model: name,
                  permissionMode,
                  ...(outputSchema && { outputSchema }),
                  ...(cwd !== undefined && { cwd: resolve(root, cwd) }),
                },
                invocation,
                (inner, attempt) => {
                  number = attempt;
                  return withEventLog(inner, {
                    dataDir, runId, stepId: logStep, attempt, project, workflow: id,
                  });
                },
              );
              check?.(result.output);
              return {
                done: {
                  ...summarizeResult(result, { runId, stepId: logStep, attempt: number }),
                  ...(result.output !== undefined && { output: result.output }),
                  attempts,
                },
              };
            } catch (error) {
              if (!(error instanceof ProfileExhaustedError)) throw error;
              // Decided here so that it is stored: a replay must not decide again with another clock.
              const decision: ExhaustionDecision = decideExhaustion(
                error,
                deadline === undefined ? {} : { maxWaitMs: deadline - Date.now() },
              );
              return {
                exhausted:
                  decision.action === "sleep"
                    ? { decision: "sleep", until: decision.until.toISOString() }
                    : { decision: "fail", reason: decision.reason },
                partial: permissionMode === "edit" && error.attempts.some((a) => a.outcome === "failed"),
              };
            }
          });
          if ("done" in outcome) return outcome.done;
          const { exhausted } = outcome;
          if (exhausted.decision === "fail") throw new NonRetriableError(exhausted.reason);
          if (waits >= maxWaits) {
            throw new NonRetriableError(`Profile ${name} is still exhausted after ${maxWaits} wait(s) for its limit to reset.`);
          }
          partial ||= outcome.partial;
          await step.sleepUntil(`${stepId}:wait-${waits + 1}`, exhausted.until);
        }
      };

      const validate: WorkflowContext["validate"] = async (stepId, validation) => {
        const { criteria } = validation;
        if (!Array.isArray(criteria) || !criteria.length || criteria.some((c) => typeof c !== "string" || !c.trim())) {
          throw new NonRetriableError(`validate("${stepId}"): criteria must be a non-empty list of texts.`);
        }
        const { output, ...summary } = await agent(
          stepId,
          validation.profile ?? DEFAULT_VALIDATOR_PROFILE,
          validationPrompt(criteria, validation.prompt, validation.context),
          {
            permissionMode: "read-only",
            outputSchema: VALIDATION_SCHEMA,
            ...(validation.cwd !== undefined && { cwd: validation.cwd }),
            ...(validation.maxWaits !== undefined && { maxWaits: validation.maxWaits }),
          },
          (value) => checkValidation(value, criteria),
        );
        const results = checkValidation(output, criteria);
        return {
          ...summary,
          criteria: results,
          allSatisfied: results.every((r) => r.status === "satisfied"),
          indeterminate: results.some((r) => r.status === "indeterminate"),
        };
      };

      const script: WorkflowContext["script"] = (stepId, command, args = [], scriptOptions = {}) =>
        invoke(stepId, ({ signal }) =>
          runScript(command, args, { ...scriptOptions, root, baseEnv: childEnv(env), signal }),
        );

      const human = (stepId: string, kind: "approval" | "question", message: string, timeout: string | undefined) =>
        waitForHuman({ step, runId, stepId, kind, message, timeout, deadline, workflowTimeout: options.timeout });

      const approve: WorkflowContext["approve"] = async (stepId, request) => {
        const data = await human(stepId, "approval", request.message, request.timeout);
        if (!data) return { decision: "timeout" };
        return {
          // Anything but an explicit approval is a rejection.
          decision: data.decision === "approve" ? "approve" : "reject",
          ...(data.comment !== undefined && { comment: String(data.comment) }),
          by: String(data.by),
        };
      };

      const ask: WorkflowContext["ask"] = async (stepId, request) => {
        const data = await human(stepId, "question", request.question, request.timeout);
        return data ? { timedOut: false, answer: String(data.answer), by: String(data.by) } : { timedOut: true };
      };

      return handler({
        input,
        step,
        event: context.event,
        runId,
        attempt,
        logger: context.logger,
        invoke,
        agentStep,
        agent,
        validate,
        script,
        approve,
        ask,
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

  return {
    project,
    root,
    workflow,
    claude: agents.claude,
    codex: agents.codex,
    registerHarness: agents.register,
    createFakeHarness,
  };
}
