// Loads every .aio/workflows/*.ts of the registered projects (spec 06.00.02).
import { readdirSync, statSync } from "node:fs";
import { register } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Inngest } from "inngest";
import type { Project } from "../projects/registry.mts";
import { createProfileSource } from "../workflow/agents.mts";
import { createAioContext, definitionOf } from "../workflow/define.mts";
import type { Workflow } from "../workflow/types.mts";

export type LoadedWorkflow = { id: string; project: string; file: string; event: string };
export type LoadError = { project: string; file: string; message: string };

export type Loaded = { functions: Workflow[]; workflows: LoadedWorkflow[]; errors: LoadError[] };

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

/** A file that fails is reported and skipped. */
export async function loadWorkflows(projects: Project[], inngest: Inngest.Any, dataDir: string): Promise<Loaded> {
  if (!registered) register(`data:text/javascript,${encodeURIComponent(AS_MODULE)}`);
  registered = true;
  const loaded: Loaded = { functions: [], workflows: [], errors: [] };
  const events = new Set<string>();
  const profiles = createProfileSource();
  for (const { name: project, root } of projects) {
    const aio = createAioContext({ inngest, project, root, dataDir, profiles });
    for (const file of workflowFiles(root)) {
      try {
        const module = (await import(pathToFileURL(file).href)) as { default?: unknown };
        if (typeof module.default !== "function") throw new Error("The default export must be a function (aio) => aio.workflow(...).");
        const created: unknown[] = [await module.default(aio)].flat();
        const found = created.map((fn) => {
          const definition = definitionOf(fn);
          if (!definition) throw new Error("The default export must return aio.workflow(...) or an array of them.");
          return { fn: fn as Workflow, definition };
        });
        const ids = found.map((f) => f.definition.event);
        const duplicate = ids.find((event, i) => events.has(event) || ids.indexOf(event) !== i);
        if (duplicate) throw new Error(`Workflow ID already defined for this project (event ${duplicate}).`);
        for (const { fn, definition } of found) {
          events.add(definition.event);
          loaded.functions.push(fn);
          loaded.workflows.push({ id: definition.functionId, project, file, event: definition.event });
        }
      } catch (error) {
        loaded.errors.push({ project, file, message: error instanceof Error ? error.message : String(error) });
      }
    }
  }
  return loaded;
}
