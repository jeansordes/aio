// Durable step port (spec 07.00.00): what a run needs from the engine. No engine type here.

export type Logger = { info(...args: unknown[]): void; warn(...args: unknown[]): void; error(...args: unknown[]): void };

/** A human or external reply awaited by a run, matched on the run and step IDs. */
export type SignalWait = {
  /** Signal name, such as aio/approval. */
  name: string;
  runId: string;
  stepId: string;
  timeoutSeconds: number;
};

/**
 * Steps of one run. The engine may replay the handler from the top: results are memoized by
 * step ID and occurrence, so everything outside a step must be repeatable.
 */
export type DurableSteps = {
  /** Runs `action` once and returns its stored (JSON) result on every replay. */
  run<R>(id: string, action: () => R | Promise<R>): Promise<Awaited<R>>;
  /** Suspends the run, without a process waiting, until `until`. */
  sleepUntil(id: string, until: Date | string): Promise<void>;
  /** Data of the matching signal, or null after the timeout. */
  waitForSignal(id: string, wait: SignalWait): Promise<Record<string, any> | null>;
  /** Publishes an event other parts of aio may react to (notifications). */
  emit(id: string, event: { name: string; data: unknown }): Promise<void>;
};

/** One execution of a run, as handed by the engine adapter. */
export type Execution = {
  runId: string;
  /** 0-based retry number of the current execution (of the step being retried, if any). */
  attempt: number;
  /** Data the run was started with. */
  input: unknown;
  steps: DurableSteps;
  logger: Logger;
};

/** A workflow as the engine sees it: aio-owned, converted into engine functions by the adapter. */
export type RunnableWorkflow = {
  /** Workflow ID as written in the file. */
  id: string;
  /** "<project>/<id>". */
  key: string;
  project: string;
  description: string | undefined;
  /** Maximum duration from the start; the engine stops the run a little after it. */
  timeoutMs: number | undefined;
  /** Throws on invalid input. */
  validate(input: unknown): unknown;
  execute(execution: Execution): Promise<unknown>;
};

/** Fails the run at once, without retry. */
export class FatalError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "FatalError";
  }
}

/** Fatal errors keep their meaning across adapters; NonRetriableError is accepted for compatibility. */
export const isFatal = (error: unknown): boolean => {
  const name = (error as { name?: unknown } | null)?.name;
  return name === "FatalError" || name === "NonRetriableError";
};
