// The graph of a run, for the CLI and the web view (spec 06.08.01).
import type { RunView } from "../core/engine.mts";
import { listRunLogs, readStepLog } from "../logs/index.mts";
import { overlayRun, type RunGraph } from "./overlay.mts";
import { readRunGraph } from "./store.mts";

/** The agent step still writing its log: the engine reports an executing step without its name. */
export async function activeStep(dataDir: string, runId: string): Promise<string | undefined> {
  for (const { stepName, attempt } of (await listRunLogs(dataDir, runId)).toReversed()) {
    const records = await readStepLog(dataDir, runId, stepName, attempt);
    if (records.at(-1)?.type === "end") continue;
    const start = records.find((record) => record.type === "start");
    return start?.type === "start" ? start.stepId : stepName;
  }
  return undefined;
}

/** Undefined when the workflow has no graph (a run older than graphs, or a file that did not parse). */
export async function loadRunGraph(dataDir: string, view: RunView, active?: string): Promise<RunGraph | undefined> {
  const graph = readRunGraph(dataDir, view.run);
  if (!graph?.nodes.length) return undefined;
  const unnamed = view.steps.some((step) => !step.name && step.status === "running");
  return overlayRun(graph, view, active ?? (unnamed ? await activeStep(dataDir, view.run.id) : undefined));
}
