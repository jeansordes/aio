// Public types of workflow files (specs 06.01.00, 07.00.01). Workflow files only need `import type`.
// Nothing here names the engine: see src/core for the ports.
import type { Logger, RunnableWorkflow } from "../core/durable.mts";
import type { ClaudeHarnessOptions } from "../harness/claude.mts";
import type { CodexHarnessOptions } from "../harness/codex.mts";
import type { FakeHarness, FakeScript, Harness, HarnessResult, JsonSchema, PermissionMode, RunOptions } from "../harness/index.mts";
import type { StepSummary } from "../logs/summary.mts";
import type { ProfileAttempt } from "../profiles/harness.mts";
import type { ScriptOptions, ScriptResult } from "./script.mts";
import type { CriterionResult } from "./validate.mts";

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

export type AgentOptions = {
  /** Default "edit". */
  permissionMode?: PermissionMode;
  /** The answer must be JSON of this shape; it is returned as `output`. */
  outputSchema?: JsonSchema;
  /** Relative to the project root, which is the default. */
  cwd?: string;
  /** Waits for a quota reset before giving up. Default 3. */
  maxWaits?: number;
};

/** Stored as the step output; the full session is in `logFile`. */
export type AgentResult = StepSummary & {
  output?: unknown;
  /** Profile entries considered by the successful step. */
  attempts: ProfileAttempt[];
};

export type ValidateOptions = {
  criteria: string[];
  /** Default "low". */
  profile?: string;
  /** Added to the validator instructions. */
  prompt?: string;
  /** Evidence the validator cannot produce itself, such as `script` results. */
  context?: unknown;
  cwd?: string;
  maxWaits?: number;
};

export type ValidationResult = Omit<AgentResult, "output"> & {
  /** One entry per criterion, in the order given. */
  criteria: CriterionResult[];
  allSatisfied: boolean;
  /** At least one criterion could not be verified. */
  indeterminate: boolean;
};

export type ApprovalResult =
  | { decision: "approve" | "reject"; comment?: string; by: string }
  | { decision: "timeout"; comment?: undefined; by?: undefined };

export type AnswerResult =
  | { timedOut: false; answer: string; by: string }
  | { timedOut: true; answer?: undefined; by?: undefined };

export type WorkflowContext<T = unknown> = {
  input: T;
  runId: string;
  /** 0-based retry number of the current execution. */
  attempt: number;
  logger: Logger;
  /**
   * Runs `action` once as a durable step: on a replay or after a restart its stored result is
   * returned. The result must be JSON. Not counted against maxInvocations.
   */
  run<R>(stepId: string, action: () => R | Promise<R>): Promise<Awaited<R>>;
  /** Suspends the run, without a process waiting, for a duration such as "10m" or "2h". */
  sleep(stepId: string, duration: string): Promise<void>;
  /** Suspends the run until a time. */
  sleepUntil(stepId: string, until: Date | string): Promise<void>;
  /**
   * Runs an agent session as one durable step, counted against the run limit.
   * A retried or resumed step tells the agent to inspect the project first.
   */
  agentStep(stepId: string, harness: Harness, options: AgentStepOptions): Promise<HarnessResult>;
  /** Like run, for anything that counts as an invocation (scripts, custom agents). */
  invoke<R>(stepId: string, action: (context: InvocationContext) => R | Promise<R>): Promise<R>;
  /**
   * Runs an agent of a model profile (default "mid") as a durable step, falling back through the
   * profile and waiting for quota resets. The session is logged and counts against the run limit.
   */
  agent(stepId: string, profile: string | undefined, prompt: string, options?: AgentOptions): Promise<AgentResult>;
  /**
   * A separate read-only agent judges each criterion with evidence. It cannot run tests: run them
   * with `script` and pass their results as `context`.
   */
  validate(stepId: string, options: ValidateOptions): Promise<ValidationResult>;
  /** Runs a command without a shell. A failing command is a result, not an error. */
  script(stepId: string, command: string, args?: string[], options?: ScriptOptions): Promise<ScriptResult>;
  /**
   * Pauses the run until a human approves or rejects. Default timeout "7d". `remind` ("4h", at
   * least "5m") notifies again while nobody replied; default notifications.remind, `false` for none.
   */
  approve(stepId: string, request: { message: string; timeout?: string; remind?: string | false }): Promise<ApprovalResult>;
  /** Pauses the run until a human answers. Default timeout "7d". `remind` as for approve. */
  ask(stepId: string, request: { question: string; timeout?: string; remind?: string | false }): Promise<AnswerResult>;
};

/** What aio.workflow returns; the engine adapter turns it into engine functions. */
export type Workflow = RunnableWorkflow;

export type AioContext = {
  /** Registered project name. */
  project: string;
  /** Project root directory. */
  root: string;
  workflow<T = any>(id: string, options: WorkflowOptions<T>, handler: (context: WorkflowContext<T>) => unknown): Workflow;
  /** Claude Code harness, for `agentStep`. `agent` uses profiles instead. */
  claude(options?: ClaudeHarnessOptions): Harness;
  /** Codex harness, for `agentStep`. */
  codex(options?: CodexHarnessOptions): Harness;
  /** Makes a harness id usable in the model profiles of this project, or replaces "claude" or "codex". */
  registerHarness(id: string, harness: Harness): void;
  /** Scripted harness for tests: no process, no network. */
  createFakeHarness(script?: FakeScript | ((options: RunOptions, run: number) => FakeScript), id?: string): FakeHarness;
};

/** Default export of a workflow file. */
export type WorkflowModule = (aio: AioContext) => Workflow | Workflow[] | Promise<Workflow | Workflow[]>;
