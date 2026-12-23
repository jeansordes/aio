// Composition root of the application core (spec 08.00.00): implements its ports with the
// daemon, the engine adapter, the project registry and the log files. Interfaces call openAio().
import { spawn } from "node:child_process";
import { userInfo } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createAio, type Aio } from "./app/service.mts";
import type { AioPorts, ValidateRequest } from "./app/ports.mts";
import { connectDaemon } from "./client/connect.mts";
import { startDaemon } from "./daemon/control.mts";
import { daemonRunning } from "./daemon/state.mts";
import { followRunLogs, listRunLogs, readStepLog } from "./logs/index.mts";
import { findProjectRoot, listProjects } from "./projects/registry.mts";
import { sibling } from "./runtime.mts";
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
