// Composition root of the application core (spec 08.00.00): implements its ports with the
// daemon, the engine adapter, the project registry and the log files. Interfaces call openAio().
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { relative } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createAio, type Aio } from "./app/service.mts";
import type { AioPorts, ValidateRequest } from "./app/ports.mts";
import { connectDaemon } from "./client/connect.mts";
import { startDaemon } from "./daemon/control.mts";
import { daemonRunning } from "./daemon/state.mts";
import { extractGraphs } from "./graph/extract.mts";
import type { WorkflowGraph } from "./graph/model.mts";
import { loadRunGraph } from "./graph/run.mts";
import { readCurrentGraph } from "./graph/store.mts";
import { followRunLogs, listRunLogs, readStepLog } from "./logs/index.mts";
import { findProjectRoot, listProjects } from "./projects/registry.mts";
import { sibling } from "./runtime.mts";
import { webBaseUrl, webHostFromEnv, webPortFromEnv } from "./web/address.mts";
import { workflowFiles } from "./worker/load.mts";
import type { ValidateReply } from "./worker/validate-entry.mts";

export type { Aio } from "./app/service.mts";

/** Checks the input in a child process, so that module code of a project never runs here. */
export function validateInput(request: ValidateRequest & { dataDir: string }, env: NodeJS.ProcessEnv, timeoutMs = 30_000): Promise<void> {
  const entry = fileURLToPath(sibling(import.meta.url, "worker/validate-entry"));
  const clean = Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith("INNGEST_")));
  // What the workflow files print goes to stderr: stdout belongs to the interface.
  // Always passed: the child imports TypeScript workflow files, and this process may hold the flag already.
  const flags = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"];
  const child = spawn(process.execPath, [...flags, entry], { env: clean, stdio: ["ignore", "ignore", 2, "ipc"] });
  return new Promise((done, fail) => {
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    let reply: ValidateReply | undefined;
    child.on("message", (message) => (reply = message as ValidateReply));
    child.on("error", fail);
    child.on("close", (code) => {
      clearTimeout(timer);
      if (reply?.valid) done();
      else fail(new Error(reply?.message ?? `Could not check the input: the workflow did not load (${code ?? "timeout"}).`));
    });
    child.send(request);
  });
}

/** Graphs of the workflow files of a project, read from their source; an error per file that does not parse. */
export function readProjectGraphs(project: { root: string }): { graphs: WorkflowGraph[]; errors: string[] } {
  const graphs: WorkflowGraph[] = [];
  const errors: string[] = [];
  for (const file of workflowFiles(project.root)) {
    try {
      graphs.push(...extractGraphs(readFileSync(file, "utf8"), relative(project.root, file)));
    } catch (error) {
      errors.push(`${relative(project.root, file)}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { graphs, errors };
}

/** Whether aio's web view answers there, and not another program. */
export async function webAnswers(url: string, timeoutMs = 1000): Promise<boolean> {
  try {
    const response = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(timeoutMs) });
    return response.ok && ((await response.json()) as { aio?: unknown }).aio === true;
  } catch {
    return false;
  }
}

/** Starts `aio web --background`: it stops by itself once no page has been open for a while. */
async function startWebView(url: string, env: NodeJS.ProcessEnv, timeoutMs = 10_000): Promise<void> {
  const bin = fileURLToPath(new URL("../bin/aio.js", import.meta.url));
  const child = spawn(process.execPath, [bin, "web", "--background"], { env: { ...env, AIO_NO_UPDATE_CHECK: "1" }, detached: true, stdio: "ignore" });
  let exited: number | null | undefined;
  child.on("exit", (code) => (exited = code));
  child.on("error", () => (exited = -1));
  child.unref();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await webAnswers(url, 500)) return;
    if (exited !== undefined) break;
    await sleep(150);
  }
  throw new Error(`The web view did not start on ${url}${exited !== undefined ? ` (exit ${exited})` : ""}. Run aio web to see why.`);
}

export function realPorts(dataDir: string, env: NodeJS.ProcessEnv): AioPorts {
  return {
    daemon() {
      const state = daemonRunning(dataDir);
      if (!state) return { state: "stopped" };
      return { state: state.status, ...(state.url && { url: state.url }), ...(state.worker && { worker: state.worker }) };
    },
    async startDaemon() {
      await startDaemon(dataDir, env);
    },
    engine: () => connectDaemon(dataDir),
    projects: () => listProjects(dataDir),
    projectRootOf: findProjectRoot,
    workflowFiles,
    logs: {
      list: (runId) => listRunLogs(dataDir, runId),
      read: (runId, stepName, attempt) => readStepLog(dataDir, runId, stepName, attempt),
      follow: (runId, signal) => followRunLogs(dataDir, runId, { signal }),
    },
    graphs: {
      ofRun: (view) => loadRunGraph(dataDir, view),
      current: (key) => readCurrentGraph(dataDir, key),
      read: readProjectGraphs,
    },
    web: {
      url: () => webBaseUrl(webHostFromEnv(env), webPortFromEnv(env)),
      running: () => webAnswers(webBaseUrl(webHostFromEnv(env), webPortFromEnv(env))),
      start: () => startWebView(webBaseUrl(webHostFromEnv(env), webPortFromEnv(env)), env),
    },
    validateInput: (request) => validateInput({ ...request, dataDir }, env),
    user() {
      try {
        return userInfo().username;
      } catch {
        return env.USER ?? "aio";
      }
    },
    sleep: (ms, signal) => sleep(ms, undefined, { signal }),
  };
}

export function openAio(dataDir: string, env: NodeJS.ProcessEnv, options?: { waitMs?: number }): Aio {
  return createAio(realPorts(dataDir, env), options);
}
