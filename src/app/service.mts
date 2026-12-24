// Use cases of aio (spec 08.00.00): what every interface can do, with no interface in it.
// The terminal UI, the scripting commands and the web view all call this and nothing else.
import { isEnded, RunNotFoundError, type Pending, type Run, type RunView } from "../core/engine.mts";
import { ANSWER_EVENT, APPROVAL_EVENT, type AnswerEventData, type ApprovalEventData } from "../events.mts";
import type { WorkflowGraph } from "../graph/model.mts";
import { overlayRun, type RunGraph } from "../graph/overlay.mts";
import { safeName, type LogRecord } from "../logs/layout.mts";
import type { AioPorts, DaemonStatus, FollowedRecord, Project } from "./ports.mts";

export type { RunGraph } from "../graph/overlay.mts";

export type WorkflowEntry = {
  /** "<project>/<id>", as `start` takes it. */
  key: string;
  project: string;
  id: string;
  file: string;
  /** What its graph may not show faithfully. */
  warnings: string[];
};

export type ProjectEntry = Project & {
  workflows: WorkflowEntry[];
  /** Files the worker could not load. */
  errors: { file: string; message: string }[];
  /** Workflow files, when the worker has not reported what it loaded (daemon stopped). */
  files: string[];
};

export type RunEntry = Run & {
  /** Unanswered approvals and questions. */
  pending: number;
};

export type Overview = {
  daemon: DaemonStatus;
  projects: ProjectEntry[];
  /** Most recent first; empty when the daemon is not running. */
  runs: RunEntry[];
  /** Why the runs could not be listed. */
  error?: string;
};

/** A run, laid over its workflow graph when it has one. */
export type RunDetails = { view: RunView; graph?: RunGraph };

export type ProjectGraphs = { project: Project; graphs: WorkflowGraph[]; errors: string[] };

export type AgentTail = { stepName: string; attempt: number; records: LogRecord[] };

export type Reply =
  | { kind: "approval"; decision: ApprovalEventData["decision"]; comment?: string }
  | { kind: "question"; answer: string };

export type Aio = ReturnType<typeof createAio>;

const describePending = (pending: Pending[]): string =>
  pending.length ? `\nPending:\n${pending.map((p) => `  ${p.kind} "${p.stepId}": ${p.message}`).join("\n")}` : "";

export function selectRequest(view: RunView, kind: Pending["kind"], stepId: string | undefined): Pending {
  const { run, pending } = view;
  const candidates = pending.filter((p) => p.kind === kind && (stepId === undefined || p.stepId === stepId));
  if (candidates.length === 1) return candidates[0]!;
  if (candidates.length) throw new Error(`Run ${run.id} has several pending ${kind}s: give the step.${describePending(pending)}`);
  const what = stepId === undefined ? `no pending ${kind}` : `no pending ${kind} "${stepId}"`;
  throw new Error(`Run ${run.id} (${run.status}) has ${what}.${describePending(pending)}`);
}

export function createAio(ports: AioPorts, { waitMs = 10_000, pollMs = 200 }: { waitMs?: number; pollMs?: number } = {}) {
  const projectOf = (cwd: string): Project | undefined => {
    const root = ports.projectRootOf(cwd);
    return root === undefined ? undefined : ports.projects().find((p) => p.root === root);
  };

  function projects(daemon = ports.daemon()): ProjectEntry[] {
    const worker = daemon.worker;
    return ports.projects().map((project) => {
      const workflows = (worker?.workflows ?? [])
        .filter((w) => w.project === project.name)
        .map((w) => ({ key: w.id, project: project.name, id: w.id.slice(project.name.length + 1), file: w.file, warnings: w.graphWarnings ?? [] }));
      const errors = (worker?.errors ?? []).filter((e) => e.project === project.name).map(({ file, message }) => ({ file, message }));
      // Without a worker report, the files are all that is known.
      const files = workflows.length || errors.length ? [] : ports.workflowFiles(project.root);
      return { ...project, workflows, errors, files };
    });
  }

  async function withPending(runs: Run[]): Promise<RunEntry[]> {
    const engine = ports.engine();
    return Promise.all(
      runs.map(async (run) => ({ ...run, pending: isEnded(run.status) ? 0 : (await engine.inspect(run.id).catch(() => undefined))?.pending.length ?? 0 })),
    );
  }

  function resolveProject(name: string, cwd: string): { project: Project; id: string } {
    const slash = name.indexOf("/");
    let project: Project | undefined;
    if (slash >= 0) {
      project = ports.projects().find((p) => p.name === name.slice(0, slash));
      if (!project) throw new Error(`No registered project named "${name.slice(0, slash)}". See: aio ls`);
    } else {
      project = projectOf(cwd);
      if (!project) throw new Error("Not inside a project: use <project>/<id>. See: aio ls");
    }
    return { project, id: name.slice(slash + 1) };
  }

  function resolveWorkflow(name: string, cwd: string): { project: Project; id: string } {
    const { project, id } = resolveProject(name, cwd);
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`Invalid workflow ID "${id}".`);
    return { project, id };
  }

  /** A new or edited workflow takes the worker a few seconds to load. */
  async function waitForWorkflow(project: Project, id: string): Promise<void> {
    const wanted = `${project.name}/${id}`;
    const deadline = Date.now() + waitMs;
    for (;;) {
      const worker = ports.daemon().worker;
      if (worker?.workflows.some((w) => w.id === wanted)) return;
      if (Date.now() > deadline) {
        const known = worker?.workflows.filter((w) => w.project === project.name).map((w) => w.id) ?? [];
        const errors = worker?.errors.filter((e) => e.project === project.name).map((e) => `  ${e.file}: ${e.message}`) ?? [];
        throw new Error(
          [
            `The worker has no workflow "${wanted}". Loaded for this project: ${known.join(", ") || "none"}.`,
            ...(errors.length ? ["Files that failed to load:", ...errors] : []),
          ].join("\n"),
        );
      }
      await ports.sleep(250);
    }
  }

  return {
    daemon: (): DaemonStatus => ports.daemon(),
    startDaemon: (): Promise<void> => ports.startDaemon(),

    /** Projects and their workflows. Works without the daemon. */
    projects: () => projects(),

    /** Everything a home screen shows, in one call. */
    async overview({ limit = 30 }: { limit?: number } = {}): Promise<Overview> {
      const daemon = ports.daemon();
      const overview: Overview = { daemon, projects: projects(daemon), runs: [] };
      if (daemon.state !== "running") return overview;
      try {
        overview.runs = await withPending(await ports.engine().listRuns(limit));
      } catch (error) {
        overview.error = (error as Error).message;
      }
      return overview;
    },

    /** Steps, pending requests and, once ended, the output or error. */
    inspect: (runId: string): Promise<RunView> => ports.engine().inspect(runId),

    /** The run and its steps laid over the graph of its workflow. */
    async run(runId: string): Promise<RunDetails> {
      const view = await ports.engine().inspect(runId);
      const graph = await ports.graphs.ofRun(view).catch(() => undefined);
      return graph ? { view, graph } : { view };
    },

    /** Recent runs of one workflow ("<project>/<id>"), most recent first. */
    async runsOf(workflow: string, limit = 15): Promise<Run[]> {
      return (await ports.engine().listRuns(100)).filter((run) => run.workflow === workflow).slice(0, limit);
    },

    /** Graph of a loaded workflow ("<project>/<id>"), before any run. */
    workflowGraph(key: string): RunGraph {
      const graph = ports.graphs.current(key);
      if (!graph) throw new Error(`No graph for workflow ${key}.`);
      return overlayRun(graph, undefined);
    },

    /**
     * Graphs of the workflows of a project read from their source, without the daemon:
     * `target` is "<project>", "<project>/<id>", "<id>" of the project containing `cwd`, or nothing.
     */
    projectGraphs(target: string | undefined, cwd: string): ProjectGraphs & { id?: string } {
      let project: Project | undefined;
      let id: string | undefined;
      if (target?.includes("/")) ({ project, id } = resolveProject(target, cwd));
      else {
        project = projectOf(cwd);
        if (!project) throw new Error("Not inside a project with .aio/. Give <project>/<id>, or see: aio project ls");
        id = target;
      }
      const { graphs, errors } = ports.graphs.read(project);
      const shown = id === undefined ? graphs : graphs.filter((graph) => graph.workflow === id);
      if (id !== undefined && !shown.length) throw new Error([`No workflow ${id} in project ${project.name}.`, ...errors].join("\n"));
      return { project, graphs: shown, errors, ...(id !== undefined && { id }) };
    },

    /** The latest run of the project containing `cwd`, else of any project. */
    async latestRun(cwd: string): Promise<string> {
      const project = projectOf(cwd)?.name;
      const run = (await ports.engine().listRuns(100)).find((r) => !project || r.workflow.startsWith(`${project}/`));
      if (!run) throw new Error(project ? `No run yet in project ${project}.` : "No run yet.");
      return run.id;
    },

    /** Starts a workflow ("<id>" of the project containing `cwd`, or "<project>/<id>") and returns the run ID. */
    async start(name: string, input: unknown, { cwd }: { cwd: string }): Promise<string> {
      if (typeof input !== "object" || input === null || Array.isArray(input)) throw new Error("The input must be a JSON object.");
      const engine = ports.engine();
      const { project, id } = resolveWorkflow(name, cwd);
      await waitForWorkflow(project, id);
      await ports.validateInput({ project, workflow: `${project.name}/${id}`, input });
      return engine.startRun(project.name, id, input, { timeoutMs: 3 * waitMs });
    },

    /**
     * Replies to a pending approval or question. Waits until the run listens (an earlier
     * reply would be lost), then until it has taken the reply.
     */
    async reply(runId: string, reply: Reply, stepId?: string): Promise<{ stepId: string; received: boolean }> {
      const engine = ports.engine();
      let deadline = Date.now() + waitMs;
      let request = selectRequest(await engine.inspect(runId), reply.kind, stepId);
      while (!request.ready) {
        if (Date.now() > deadline) throw new Error(`Run ${runId} is not waiting for "${request.stepId}" yet. Try again.`);
        await ports.sleep(pollMs);
        request = selectRequest(await engine.inspect(runId), reply.kind, request.stepId);
      }
      const by = ports.user();
      if (reply.kind === "approval") {
        const { decision, comment } = reply;
        await engine.signal(APPROVAL_EVENT, { runId, stepId: request.stepId, decision, ...(comment !== undefined && { comment }), by } satisfies ApprovalEventData);
      } else {
        await engine.signal(ANSWER_EVENT, { runId, stepId: request.stepId, answer: reply.answer, by } satisfies AnswerEventData);
      }
      deadline = Date.now() + waitMs;
      while (Date.now() < deadline) {
        await ports.sleep(pollMs);
        const { pending } = await engine.inspect(runId);
        if (!pending.some((p) => p.stepId === request.stepId && p.ready)) return { stepId: request.stepId, received: true };
      }
      return { stepId: request.stepId, received: false };
    },

    /** No further step starts; a step already executing is not interrupted. */
    async cancel(runId: string): Promise<"cancelled" | "requested"> {
      const engine = ports.engine();
      let run = await engine.getRun(runId);
      if (!run) throw new RunNotFoundError(runId);
      if (isEnded(run.status)) throw new Error(`Run ${runId} has already ended (${run.status}).`);
      await engine.cancel(runId);
      const deadline = Date.now() + waitMs;
      while (!isEnded(run.status) && Date.now() < deadline) {
        await ports.sleep(pollMs);
        run = (await engine.getRun(runId)) ?? run;
      }
      if (run.status === "cancelled") return "cancelled";
      if (isEnded(run.status)) throw new Error(`Run ${runId} ended before it could be cancelled (${run.status}).`);
      return "requested";
    },

    /** Agent logs of a run, step by step (only `step` when given). */
    async logs(runId: string, step?: string): Promise<AgentTail[]> {
      const refs = (await ports.logs.list(runId)).filter((log) => step === undefined || log.stepName === step || log.stepName === safeName(step));
      const logs = await Promise.all(refs.map(async (ref) => ({ ...ref, records: await ports.logs.read(runId, ref.stepName, ref.attempt) })));
      if (!logs.length && ports.daemon().state === "running" && !(await ports.engine().getRun(runId))) throw new RunNotFoundError(runId);
      return logs;
    },

    /** The agent at work: the latest step log that is not finished, else the latest one. */
    async activeAgent(runId: string): Promise<AgentTail | undefined> {
      let latest: AgentTail | undefined;
      for (const { stepName, attempt } of (await ports.logs.list(runId)).toReversed()) {
        const records = await ports.logs.read(runId, stepName, attempt);
        latest ??= { stepName, attempt, records };
        if (records.at(-1)?.type !== "end") return { stepName, attempt, records };
      }
      return latest;
    },

    /** Log records as they are written, until the run ends or `signal` aborts. */
    async *followLogs(runId: string, { signal, everyMs = 1000 }: { signal?: AbortSignal; everyMs?: number } = {}): AsyncGenerator<FollowedRecord> {
      const engine = ports.engine();
      if (!(await engine.getRun(runId))) throw new RunNotFoundError(runId);
      const stop = new AbortController();
      const abort = () => stop.abort();
      signal?.addEventListener("abort", abort);
      // The logs do not say when a run is over: the engine does.
      let failure: unknown;
      const watcher = (async () => {
        while (!stop.signal.aborted) {
          const run = await engine.getRun(runId);
          const ended = run !== undefined && isEnded(run.status);
          // Leaves time to read what was written last.
          await ports.sleep(ended ? 600 : everyMs, stop.signal).catch(() => {});
          if (ended) return stop.abort();
        }
      })().catch((error) => {
        failure = error;
        stop.abort();
      });
      try {
        yield* ports.logs.follow(runId, stop.signal);
      } finally {
        stop.abort();
        signal?.removeEventListener("abort", abort);
      }
      await watcher;
      if (failure) throw failure;
    },

    /** Web view address of a run or of the home page, if the web view runs. */
    async webUrl(runId?: string): Promise<string | undefined> {
      if (!(await ports.web.running())) return undefined;
      const base = ports.web.url();
      return runId === undefined ? base : `${base}/runs/${encodeURIComponent(runId)}`;
    },

    /** Starts the web view in the background unless it runs, and returns its address. */
    async openWeb(runId?: string): Promise<string> {
      if (!(await ports.web.running())) await ports.web.start();
      const base = ports.web.url();
      return runId === undefined ? base : `${base}/runs/${encodeURIComponent(runId)}`;
    },

    /** Engine UI address of a run, or of the run list. */
    async engineUrl(runId?: string): Promise<string> {
      const engine = ports.engine();
      if (runId !== undefined && !(await engine.getRun(runId))) throw new RunNotFoundError(runId);
      return engine.uiUrl(runId);
    },
  };
}
