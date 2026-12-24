// Driven ports of the application core (spec 08.00.00). The composition root (src/aio.mts)
// implements them; the interfaces (tui/, cli/, web/) never see them.
import type { EngineClient, RunView } from "../core/engine.mts";
import type { WorkflowGraph } from "../graph/model.mts";
import type { RunGraph } from "../graph/overlay.mts";
import type { LogRecord } from "../logs/layout.mts";

export type Project = { name: string; root: string };

export type LoadedWorkflow = {
  id: string;
  project: string;
  file: string;
  /** What its graph may not show faithfully (spec 06.08.00). */
  graphWarnings?: string[];
};
export type LoadError = { project: string; file: string; message: string };

export type DaemonStatus = {
  state: "stopped" | "starting" | "running" | "stopping";
  /** Engine API and UI. */
  url?: string;
  worker?: { status: "starting" | "ready" | "failed"; workflows: LoadedWorkflow[]; errors: LoadError[]; message?: string };
};

export type StepLogRef = { stepName: string; attempt: number };
export type FollowedRecord = StepLogRef & { record: LogRecord };

export type ValidateRequest = { project: Project; workflow: string; input: unknown };

export type AioPorts = {
  daemon(): DaemonStatus;
  /** Starts the daemon in the background and resolves once it runs. */
  startDaemon(): Promise<void>;
  /** Client of the running engine; throws when the daemon is not running. */
  engine(): EngineClient;
  projects(): Project[];
  /** Root of the project containing `cwd`, if any. */
  projectRootOf(cwd: string): string | undefined;
  workflowFiles(root: string): string[];
  logs: {
    list(runId: string): Promise<StepLogRef[]>;
    read(runId: string, stepName: string, attempt: number): Promise<LogRecord[]>;
    follow(runId: string, signal: AbortSignal): AsyncIterable<FollowedRecord>;
  };
  /** Loads the workflow away from this process and checks the input against its schema. */
  validateInput(request: ValidateRequest): Promise<void>;
  graphs: {
    /** The run laid over the graph of the code it started with; undefined without a graph. */
    ofRun(view: RunView): Promise<RunGraph | undefined>;
    /** Current graph of a loaded workflow ("<project>/<id>"). */
    current(key: string): WorkflowGraph | undefined;
    /** Graphs read from the source files of a project, without loading them; one error per unreadable file. */
    read(project: Project): { graphs: WorkflowGraph[]; errors: string[] };
  };
  /** The web view (spec 08.03.00): a separate process. */
  web: {
    /** Where it listens, whether it runs or not. */
    url(): string;
    running(): Promise<boolean>;
    /** Starts it in the background; resolves once it answers. */
    start(): Promise<void>;
  };
  /** Who replies to approvals and questions. */
  user(): string;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
};
