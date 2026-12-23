// Worker connection port on Inngest Connect (specs 06.00.02, 07.01.00).
import { Inngest } from "inngest";
import { connect } from "inngest/connect";
import type { WorkerConnectOptions, WorkerConnection } from "../../core/engine.mts";
import { lifecycleFunction } from "./lifecycle.mts";
import { APP_ID, NOTIFY_FUNCTION_ID } from "./names.mts";
import { workflowFunction } from "./steps.mts";

export function inngestFunctions(inngest: Inngest.Any, { workflows, lifecycle, env, logger }: Omit<WorkerConnectOptions, "version" | "instanceId">) {
  const functions: unknown[] = workflows.map((workflow) => workflowFunction(inngest, workflow));
  if (lifecycle) {
    if (workflows.some((w) => w.key === NOTIFY_FUNCTION_ID)) {
      logger.error(`[worker] notifications disabled: the workflow ${NOTIFY_FUNCTION_ID} uses their ID`);
    } else {
      const notifier = lifecycleFunction(inngest, lifecycle, { env, log: (message) => logger.error(`[worker] ${message}`) });
      if (notifier) functions.push(notifier);
    }
  }
  // Connect needs at least one function to register the app.
  if (!functions.length) functions.push(inngest.createFunction({ id: "aio-idle", triggers: [{ event: "aio/idle" }] }, () => null));
  return functions;
}

export async function connectWorker(options: WorkerConnectOptions): Promise<WorkerConnection> {
  // A new app version on each load makes the server drop removed functions.
  const inngest = new Inngest({ id: APP_ID, appVersion: options.version });
  const connection = await connect({
    apps: [{ client: inngest, functions: inngestFunctions(inngest, options) as any[] }],
    instanceId: options.instanceId,
    handleShutdownSignals: [],
  });
  return { close: () => connection.close() };
}
