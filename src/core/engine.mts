// Engine host, client and worker ports (spec 07.00.02). Adapters implement EngineAdapter.
import type { PendingRequest } from "../events.mts";
import type { Logger, RunnableWorkflow } from "./durable.mts";

export type ServiceExit = { service: string; code: number | null; signal: NodeJS.Signals | null };

/** How the engine services are exposed. */
export type IsolationReport = {
  mode: "namespace" | "none";
  /** Why there is no namespace, when there is none. */
  reason?: string;
  /** Ports listening on every interface; empty when isolated. */
  exposedPorts: number[];
};

export type EngineStartOptions = {
  dataDir: string;
  /** Address of the API and gateway on the host. Default 127.0.0.1. */
  host?: string;
  ports?: Record<string, number>;
  env?: NodeJS.ProcessEnv;
  /** Called as soon as each process exists, so a dead daemon's processes can be stopped. */
  onSpawn?: (service: string, pid: number) => void;
};

export type EngineServices = {
  /** API and web UI. */
  url: string;
  /** Processes to stop if the daemon dies, in start order. */
  pids: { service: string; pid: number }[];
  isolation: IsolationReport;
  /** Resolves when a service exits without stop() having been called. */
  exited: Promise<ServiceExit>;
  /** Environment of the workers (connection settings and keys). */
  workerEnv(): Record<string, string>;
  /** Stops the services in reverse order; steps in flight resume on the next start. */
  stop(options?: { timeoutMs?: number }): Promise<void>;
};

export type RunStatus = "queued" | "running" | "completed" | "failed" | "cancelled" | "skipped";

export type Run = {
  id: string;
  /** "<project>/<workflow id>". */
  workflow: string;
  status: RunStatus;
  queuedAt?: string;
  startedAt?: string;
  endedAt?: string;
};

export type StepView = {
  /** Step ID; undefined while the engine only knows that a step is executing. */
  name?: string;
  status: string;
  startedAt?: string;
  endedAt?: string;
  attempts: number;
  /** Decision, answer or error, in a few words. */
  detail?: string;
};

export type Pending = PendingRequest & {
  /** The run is already waiting for the signal, so a reply sent now is received. */
  ready: boolean;
};

export type RunView = { run: Run; steps: StepView[]; pending: Pending[]; output?: unknown };

/** Message of an error output, which engines may nest under `error`. */
export function errorMessage(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const error = value as { message?: unknown; error?: unknown };
  if (typeof error.message === "string") return error.message;
  return errorMessage(error.error);
}

export const isEnded = (status: RunStatus): boolean => status !== "queued" && status !== "running";

export class RunNotFoundError extends Error {
  constructor(runId: string) {
    super(`Run not found: ${runId}. See: aio ls`);
  }
}

/** What the CLI needs from a running engine. */
export type EngineClient = {
  /** API and web UI. */
  url: string;
  /** Web UI address of a run, or of the run list. */
  uiUrl(runId?: string): string;
  /** Starts a run of an already loaded workflow and returns its ID once the engine has scheduled it. */
  startRun(project: string, workflowId: string, input: unknown, options?: { timeoutMs?: number }): Promise<string>;
  /** Most recent first, workflow runs only. At most 100. */
  listRuns(limit: number): Promise<Run[]>;
  getRun(runId: string): Promise<Run | undefined>;
  /** Steps, pending requests and, for an ended run, its output or error. Throws RunNotFoundError. */
  inspect(runId: string): Promise<RunView>;
  cancel(runId: string): Promise<void>;
  /** Delivers a signal awaited with waitForSignal. */
  signal(name: string, data: { runId: string; stepId: string } & Record<string, unknown>): Promise<void>;
};

export type RunNoticeEvent = "started" | "approval_required" | "completed" | "failed" | "cancelled";

export type RunNotice = {
  event: RunNoticeEvent;
  project: string;
  workflow: string;
  runId?: string;
  reason?: string;
  request?: { kind: "approval" | "question"; stepId: string };
  /** Number of the reminder of a request still unanswered; absent the first time. */
  reminder?: number;
};

/** Receives run lifecycle notices; never makes a run fail. */
export type LifecycleHandler = {
  events: ReadonlySet<RunNoticeEvent>;
  handle(notice: RunNotice): Promise<void>;
};

export type WorkerConnectOptions = {
  workflows: RunnableWorkflow[];
  lifecycle?: LifecycleHandler;
  /** Changes on each load, so the engine drops removed workflows. */
  version: string;
  instanceId: string;
  env: NodeJS.ProcessEnv;
  logger: Logger;
};

export type WorkerConnection = { close(): Promise<void> };

export type EngineAdapter = {
  name: string;
  start(options: EngineStartOptions): Promise<EngineServices>;
  /** Client of the engine started by the daemon of `dataDir`, at `url`. */
  client(dataDir: string, url: string): EngineClient;
  connectWorker(options: WorkerConnectOptions): Promise<WorkerConnection>;
  /** Default ports, named. */
  defaultPorts: Record<string, number>;
  /** Environment variables naming each port. */
  portVariables: Record<string, string>;
};
