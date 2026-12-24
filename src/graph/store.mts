// Where graphs are kept (spec 06.08.00): the current one of each loaded workflow, and a copy per run
// taken when it starts, so a run is always shown with the code it ran.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { runLogDir, safeName } from "../logs/index.mts";
import type { WorkflowGraph } from "./model.mts";

export const currentGraphFile = (dataDir: string, project: string, workflow: string): string =>
  join(dataDir, "graphs", safeName(project), `${safeName(workflow)}.json`);

export const runGraphFile = (dataDir: string, runId: string): string => join(runLogDir(dataDir, runId), "graph.json");

function write(path: string, graph: WorkflowGraph): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify(graph)}\n`, { mode: 0o600 });
}

export function writeCurrentGraph(dataDir: string, project: string, graph: WorkflowGraph): void {
  write(currentGraphFile(dataDir, project, graph.workflow), graph);
}

/** Copies the current graph of the workflow for the run, once. Never throws: a run never fails for its graph. */
export function snapshotRunGraph(dataDir: string, project: string, workflow: string, runId: string): void {
  try {
    const target = runGraphFile(dataDir, runId);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    copyFileSync(currentGraphFile(dataDir, project, workflow), target, 1 /* COPYFILE_EXCL */);
  } catch {
    // Already copied, or no graph for this workflow.
  }
}

function read(path: string): WorkflowGraph | undefined {
  try {
    const graph = JSON.parse(readFileSync(path, "utf8")) as WorkflowGraph;
    return Array.isArray(graph?.nodes) ? graph : undefined;
  } catch {
    return undefined;
  }
}

export function readCurrentGraph(dataDir: string, key: string): WorkflowGraph | undefined {
  const slash = key.indexOf("/");
  if (slash < 0) return undefined;
  return read(currentGraphFile(dataDir, key.slice(0, slash), key.slice(slash + 1)));
}

/** The graph a run started with, else the current graph of its workflow ("<project>/<id>"). */
export function readRunGraph(dataDir: string, run: { id: string; workflow: string }): WorkflowGraph | undefined {
  return read(runGraphFile(dataDir, run.id)) ?? readCurrentGraph(dataDir, run.workflow);
}
