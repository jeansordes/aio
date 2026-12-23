// Worker process, spawned by the daemon: one per generation of the workflow files, so every reload
// starts with an empty module cache. It reports over IPC and drains before exiting.
import { Inngest } from "inngest";
import { connect } from "inngest/connect";
import { createNotifier, NOTIFY_FUNCTION_ID } from "../notify/index.mts";
import { listProjects } from "../projects/registry.mts";
import { dataDir } from "../paths.mts";
import { loadWorkflows } from "./load.mts";
import type { WorkerMessage } from "./supervisor.mts";

const report = (message: WorkerMessage) =>
  new Promise<void>((resolve) => (process.connected ? process.send!(message, () => resolve()) : resolve()));

let connection: Awaited<ReturnType<typeof connect>> | undefined;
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
  // A new app version on each load makes the server drop removed functions.
  const inngest = new Inngest({ id: "aio", appVersion: `${Date.now()}-${generation}` });
  const { functions, workflows, errors } = await loadWorkflows(listProjects(data), inngest, data);
  for (const error of errors) console.error(`[worker] ${error.file}: ${error.message}`);
  const notifier = workflows.some((w) => w.id === NOTIFY_FUNCTION_ID)
    ? console.error(`[worker] notifications disabled: the workflow ${NOTIFY_FUNCTION_ID} uses their ID`)
    : createNotifier({ inngest, log: (message) => console.error(`[worker] ${message}`) });
  if (notifier) functions.push(notifier);
  // Connect needs at least one function to register the app.
  const placeholder = inngest.createFunction({ id: "aio-idle", triggers: [{ event: "aio/idle" }] }, () => null);
  if (!closing) {
    connection = await connect({
      apps: [{ client: inngest, functions: functions.length ? (functions as any[]) : [placeholder] }],
      instanceId: `aio-worker-${process.pid}`,
      handleShutdownSignals: [],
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
