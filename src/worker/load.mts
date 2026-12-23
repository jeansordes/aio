// Loads every .aio/workflows/*.ts of the registered projects (spec 06.00.02).
import { readdirSync, readFileSync, statSync } from "node:fs";
import { register } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { RunnableWorkflow } from "../core/durable.mts";
import { extractGraphs } from "../graph/extract.mts";
import type { WorkflowGraph } from "../graph/model.mts";
import { writeCurrentGraph } from "../graph/store.mts";
import type { Project } from "../projects/registry.mts";
import { createProfileSource } from "../workflow/agents.mts";
import { createAioContext, definitionOf } from "../workflow/define.mts";

export type LoadedWorkflow = {
  id: string;
  project: string;
  file: string;
  /** What its graph may not show faithfully (spec 06.08.00). */
  graphWarnings?: string[];
};
export type LoadError = { project: string; file: string; message: string };

export type Loaded = { definitions: RunnableWorkflow[]; workflows: LoadedWorkflow[]; errors: LoadError[] };

export const workflowDir = (root: string) => join(root, ".aio", "workflows");

export function workflowFiles(root: string): string[] {
  const directory = workflowDir(root);
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    return [];
  }
  return names
    .filter((name) => /\.m?ts$/.test(name) && !/\.d\.m?ts$/.test(name) && !name.startsWith("."))
    .sort()
    .map((name) => join(directory, name));
}

/** Changes whenever the project list or anything a workflow may import does. */
export function workflowSignature(projects: Project[]): string {
  const parts: string[] = [];
  const walk = (directory: string, depth: number) => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      if (entry.isDirectory()) {
        if (depth < 4) walk(path, depth + 1);
      } else if (/\.(m?[jt]s|json)$/.test(entry.name)) {
        const stat = statSync(path, { throwIfNoEntry: false });
        if (stat) parts.push(`${path}:${stat.mtimeMs}:${stat.size}`);
      }
    }
  };
  for (const { name, root } of projects) {
    parts.push(`${name}=${root}`);
    walk(workflowDir(root), 0);
  }
  return parts.sort().join("\n");
}

// Workflow files are ES modules whatever the project's package.json says.
const AS_MODULE = `export const load = (url, context, next) =>
  next(url, url.startsWith("file:") && url.includes("/.aio/") && url.endsWith(".ts") ? { ...context, format: "module-typescript" } : context);`;
let registered = false;

/** Graphs of a file, read from its source; a failure becomes a warning, never a load error. */
function readGraphs(file: string): { graphs: WorkflowGraph[]; error?: string } {
  try {
    return { graphs: extractGraphs(readFileSync(file, "utf8"), file) };
  } catch (error) {
    return { graphs: [], error: `graph unavailable: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** Keeps the current graph of a workflow for the views; returns its warnings. */
function storeGraph(dataDir: string, definition: RunnableWorkflow, file: string, read: ReturnType<typeof readGraphs>): string[] {
  const found = read.graphs.find((graph) => graph.workflow === definition.id);
  const graph: WorkflowGraph = found ?? {
    workflow: definition.id,
    file,
    line: 0,
    nodes: [],
    warnings: [{ line: 0, message: read.error ?? "no aio.workflow() call with this ID in the file: its steps are not shown" }],
  };
  try {
    writeCurrentGraph(dataDir, definition.project, graph);
  } catch {
    // The views fall back to the list of steps.
  }
  return graph.warnings.map((w) => (w.line ? `line ${w.line}: ${w.message}` : w.message));
}

/** A file that fails is reported and skipped. */
export async function loadWorkflows(projects: Project[], dataDir: string): Promise<Loaded> {
  if (!registered) register(`data:text/javascript,${encodeURIComponent(AS_MODULE)}`);
  registered = true;
  const loaded: Loaded = { definitions: [], workflows: [], errors: [] };
  const keys = new Set<string>();
  const profiles = createProfileSource();
  for (const { name: project, root } of projects) {
    const aio = createAioContext({ project, root, dataDir, profiles });
    for (const file of workflowFiles(root)) {
      try {
        const module = (await import(pathToFileURL(file).href)) as { default?: unknown };
        if (typeof module.default !== "function") throw new Error("The default export must be a function (aio) => aio.workflow(...).");
        const created: unknown[] = [await module.default(aio)].flat();
        const found = created.map((value) => {
          const definition = definitionOf(value);
          if (!definition) throw new Error("The default export must return aio.workflow(...) or an array of them.");
          return definition;
        });
        const ids = found.map((d) => d.key);
        const duplicate = ids.find((key, i) => keys.has(key) || ids.indexOf(key) !== i);
        if (duplicate) throw new Error(`Workflow ID already defined for this project (${duplicate}).`);
        const graphs = readGraphs(file);
        for (const definition of found) {
          keys.add(definition.key);
          loaded.definitions.push(definition);
          const graphWarnings = storeGraph(dataDir, definition, file, graphs);
          loaded.workflows.push({ id: definition.key, project, file, ...(graphWarnings.length && { graphWarnings }) });
        }
      } catch (error) {
        loaded.errors.push({ project, file, message: error instanceof Error ? error.message : String(error) });
      }
    }
  }
  return loaded;
}
