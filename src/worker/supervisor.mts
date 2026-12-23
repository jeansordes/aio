// Keeps one up-to-date worker connected. On a change, the new worker connects before the old one is
// asked to drain, so runs in flight finish where they are and later steps go to the new code.
import { spawn, type ChildProcess } from "node:child_process";
import { statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { configFile } from "../notify/config.mts";
import { listProjects } from "../projects/registry.mts";
import { nodeFlags, sibling } from "../runtime.mts";
import { workflowSignature, type LoadError, type LoadedWorkflow } from "./load.mts";

export type WorkerMessage =
  | { type: "ready"; workflows: LoadedWorkflow[]; errors: LoadError[] }
  | { type: "failed"; message: string };

export type WorkerState = {
  status: "starting" | "ready" | "failed";
  generation: number;
  pid?: number;
  workflows: LoadedWorkflow[];
  errors: LoadError[];
  message?: string;
};

export type SupervisorOptions = {
  dataDir: string;
  /** Environment of the workers, including the engine keys. */
  env: NodeJS.ProcessEnv;
  onState(state: WorkerState): void;
  /** Every live worker, draining ones included. */
  onProcesses(pids: number[]): void;
  pollMs?: number;
  readyTimeoutMs?: number;
  /** For tests. */
  spawnWorker?: (env: NodeJS.ProcessEnv) => ChildProcess;
};

const spawnWorkerProcess = (env: NodeJS.ProcessEnv) => {
  const entry = fileURLToPath(sibling(import.meta.url, "main"));
  return spawn(process.execPath, [...nodeFlags(), entry], { env, stdio: ["ignore", "inherit", "inherit", "ipc"], detached: true });
};

export function superviseWorker(options: SupervisorOptions) {
  const { dataDir, env, pollMs = 1000, readyTimeoutMs = 60_000, spawnWorker = spawnWorkerProcess } = options;
  const live = new Set<ChildProcess>();
  let current: ChildProcess | undefined;
  let next: ChildProcess | undefined;
  let generation = 0;
  let loaded = ""; // signature handled by the last started worker
  let seen = "";
  let failed = ""; // signature of the last failure, retried with a backoff
  let failures = 0;
  let retryAt = 0;
  let stopped = false;
  let state: WorkerState = { status: "starting", generation: 0, workflows: [], errors: [] };

  const publish = (change: Partial<WorkerState>) => options.onState((state = { ...state, ...change }));
  const processes = () => options.onProcesses([...live].flatMap((child) => child.pid ?? []));
  // The notifier is built from the global configuration when a worker starts.
  const signature = () => {
    const config = statSync(configFile(env), { throwIfNoEntry: false });
    return `${workflowSignature(listProjects(dataDir))}\n${config?.mtimeMs}:${config?.size}`;
  };

  function fail(message: string) {
    failures += 1;
    retryAt = Date.now() + Math.min(30_000, 1000 * 2 ** (failures - 1));
    failed = loaded;
    loaded = "";
    console.error(`[daemon] worker: ${message}`);
    // A working older worker keeps serving.
    publish(current ? { message } : { status: "failed", message });
  }

  function start(target: string) {
    loaded = target;
    const number = ++generation;
    const child = spawnWorker({ ...env, AIO_DATA_DIR: dataDir, AIO_WORKER_GENERATION: String(number) });
    next = child;
    live.add(child);
    processes();
    let ready = false;
    let reason: string | undefined;
    const timer = setTimeout(() => {
      reason = `not connected after ${readyTimeoutMs} ms`;
      child.kill("SIGKILL");
    }, readyTimeoutMs);
    child.on("message", (message: WorkerMessage) => {
      if (message.type === "failed") {
        reason = message.message;
        return;
      }
      clearTimeout(timer);
      if (stopped || next !== child) return;
      ready = true;
      failures = 0;
      const previous = current;
      current = child;
      next = undefined;
      previous?.kill("SIGTERM"); // drains, however long its running steps take
      publish({ status: "ready", generation: number, pid: child.pid!, workflows: message.workflows, errors: message.errors, message: undefined });
    });
    const gone = (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(timer);
      if (!live.delete(child)) return;
      processes();
      if (stopped) return;
      const how = signal ?? `code ${code}`;
      if (next === child) {
        next = undefined;
        fail(reason ?? `exited during startup with ${how}`);
      } else if (current === child) {
        current = undefined;
        if (ready) fail(`exited unexpectedly with ${how}`);
      }
    };
    child.once("exit", gone);
    child.on("error", (error) => {
      reason = error.message;
      if (child.pid === undefined) gone(null, null);
    });
  }

  function poll() {
    if (stopped || next) return;
    let target: string;
    try {
      // A trailing marker keeps "no project" distinct from "nothing loaded".
      target = `${signature()}\n`;
    } catch (error) {
      publish({ message: (error as Error).message });
      return;
    }
    // Act once the files have been stable for a poll, so a save in progress is not loaded.
    const stable = target === seen;
    seen = target;
    if (current && target === loaded) return;
    if (target === failed && Date.now() < retryAt) return;
    if (!current || stable) start(target);
  }

  publish({});
  poll();
  const interval = setInterval(poll, pollMs);

  return {
    /** Drains every worker, killing those still busy after timeoutMs. */
    async stop(timeoutMs: number): Promise<void> {
      stopped = true;
      clearInterval(interval);
      await Promise.all(
        [...live].map(
          (child) =>
            new Promise<void>((resolve) => {
              if (child.exitCode !== null || child.signalCode !== null) return resolve();
              const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
              child.once("exit", () => {
                clearTimeout(timer);
                resolve();
              });
              // A worker still loading has nothing to drain.
              child.kill(child === next ? "SIGKILL" : "SIGTERM");
            }),
        ),
      );
    },
  };
}
