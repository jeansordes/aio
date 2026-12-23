// Public types of workflow files (spec 06.01.00). Workflow files only need `import type`.
import type { GetStepTools, Inngest } from "inngest";
import type { FakeHarness, FakeScript, Harness, HarnessResult, RunOptions } from "../harness/index.mts";

/** Returns the typed input or throws. Zod and similar schemas work as they are. */
export type InputSchema<T> = ((input: unknown) => T) | { parse(input: unknown): T };

export type WorkflowOptions<T = unknown> = {
  description?: string;
  /** Checks the data of the triggering event before anything runs. */
  input?: InputSchema<T>;
  /** Agent and script invocations allowed per run, retries included. Default 100. */
  maxInvocations?: number;
  /** Maximum run duration from its start, such as "30m", "2h" or "1d12h". */
  timeout?: string;
};

export type AgentStepOptions = Omit<RunOptions, "attempt" | "cwd" | "signal" | "onEvent"> & {
  /** Defaults to the project root. */
  cwd?: string;
  onEvent?: RunOptions["onEvent"];
};

export type InvocationContext = {
  /** 0 for the first try of this step. */
  attempt: number;
  /** Aborted when the workflow timeout is reached. */
  signal: AbortSignal | undefined;
};

export type WorkflowContext<T = unknown> = {
  input: T;
  step: GetStepTools<Inngest.Any>;
  event: { name: string; data: any; ts?: number; id?: string };
  runId: string;
  /** 0-based retry number of the current execution. */
  attempt: number;
  logger: { info(...args: unknown[]): void; warn(...args: unknown[]): void; error(...args: unknown[]): void };
  /**
   * Runs an agent session as one durable step, counted against the run limit.
   * A retried or resumed step tells the agent to inspect the project first.
   */
  agentStep(stepId: string, harness: Harness, options: AgentStepOptions): Promise<HarnessResult>;
  /** Like step.run, for anything that counts as an invocation (scripts, custom agents). */
  invoke<R>(stepId: string, action: (context: InvocationContext) => R | Promise<R>): Promise<R>;
};

export type Workflow = import("inngest").InngestFunction.Like;

export type AioContext = {
  /** Registered project name. */
  project: string;
  /** Project root directory. */
  root: string;
  workflow<T = any>(id: string, options: WorkflowOptions<T>, handler: (context: WorkflowContext<T>) => unknown): Workflow;
  /** Scripted harness for tests: no process, no network. */
  createFakeHarness(script?: FakeScript | ((options: RunOptions, run: number) => FakeScript), id?: string): FakeHarness;
};

/** Default export of a workflow file. */
export type WorkflowModule = (aio: AioContext) => Workflow | Workflow[] | Promise<Workflow | Workflow[]>;
