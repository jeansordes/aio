// Worker process, spawned by the daemon: one per generation of the workflow files, so every reload
// starts with an empty module cache. It reports over IPC and drains before exiting.
import type { WorkerConnection } from "../core/engine.mts";
import { engine } from "../engine.mts";
import { createNotifier } from "../notify/index.mts";
import { dataDir } from "../paths.mts";
import { listProjects } from "../projects/registry.mts";
import { loadWorkflows } from "./load.mts";
import type { WorkerMessage } from "./supervisor.mts";

const report = (message: WorkerMessage) =>
  new Promise<void>((resolve) => (process.connected ? process.send!(message, () => resolve()) : resolve()));

let connection: WorkerConnection | undefined;
let closing = false;

async function shutdown(limitMs?: number): Promise<void> {
  if (closing) return;
  closing = true;
  // The daemon bounds the wait with SIGKILL; without a daemon, bound it here.
  if (limitMs !== undefined) setTimeout(() => process.exit(1), limitMs).unref();
  await connection?.close();
  process.exit(0);
}

process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
process.on("disconnect", () => void shutdown(Number(process.env.AIO_STOP_TIMEOUT_MS) || 30_000));

try {
  const data = dataDir();
  const generation = process.env.AIO_WORKER_GENERATION ?? "1";
  const { definitions, workflows, errors } = await loadWorkflows(listProjects(data), data);
  for (const error of errors) console.error(`[worker] ${error.file}: ${error.message}`);
  const lifecycle = createNotifier({ log: (message) => console.error(`[worker] ${message}`) });
  if (!closing) {
    connection = await engine.connectWorker({
      workflows: definitions,
      ...(lifecycle && { lifecycle }),
      version: `${Date.now()}-${generation}`,
      instanceId: `aio-worker-${process.pid}`,
      env: process.env,
      logger: console,
    });
    console.log(`[worker ${process.pid}] connected with ${workflows.length} workflow(s)`);
    await report({ type: "ready", workflows, errors });
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[worker] failed to start: ${message}`);
  await report({ type: "failed", message });
  process.exit(1);
}
