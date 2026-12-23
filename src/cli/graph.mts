// aio graph: the shape of workflows, read from their source without running them (spec 06.08.00).
import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { extractGraphs } from "../graph/extract.mts";
import type { WorkflowGraph } from "../graph/model.mts";
import { overlayRun } from "../graph/overlay.mts";
import { graphLines, warningLines } from "../graph/text.mts";
import { findProjectRoot, listProjects, type Project } from "../projects/registry.mts";
import { workflowFiles } from "../worker/load.mts";
import { parseArgs } from "./args.mts";
import type { CliContext } from "./main.mts";

export const GRAPH_USAGE = `Usage: aio graph [workflow]
Show the steps, conditions and loops of the workflows of the current project, or of one
(<id> or <project>/<id>), read from their source without running them. Warnings name what
the graph cannot show.`;

/** Graphs of a project, with an error per file that does not parse. */
export function projectGraphs(project: Project): { graphs: WorkflowGraph[]; errors: string[] } {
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

export async function graphCommand(args: string[], { cwd, dataDir, write }: CliContext): Promise<number> {
  const { positionals, help } = parseArgs(args, GRAPH_USAGE);
  if (help) return write(GRAPH_USAGE), 0;
  if (positionals.length > 1) throw new Error(GRAPH_USAGE);
  const [target] = positionals;
  const projects = listProjects(dataDir);
  const slash = target?.indexOf("/") ?? -1;
  let project: Project | undefined;
  if (slash >= 0) {
    project = projects.find((p) => p.name === target!.slice(0, slash));
    if (!project) throw new Error(`Unknown project: ${target!.slice(0, slash)}. See: aio project ls`);
  } else {
    const root = findProjectRoot(cwd);
    project = projects.find((p) => p.root === root);
    if (!project) throw new Error("Not inside a project with .aio/. Give <project>/<id>, or see: aio project ls");
  }
  const id = slash >= 0 ? target!.slice(slash + 1) : target;
  const { graphs, errors } = projectGraphs(project);
  const shown = id === undefined ? graphs : graphs.filter((graph) => graph.workflow === id);
  if (id !== undefined && !shown.length) throw new Error([`No workflow ${id} in project ${project.name}.`, ...errors].join("\n"));
  const blocks = shown.map((graph) => {
    const lines = graph.nodes.length ? graphLines(overlayRun(graph, undefined), { run: false }) : ["  (no step found)"];
    return [`${project!.name}/${graph.workflow}  (${graph.file}:${graph.line})`, ...lines, ...warningLines(graph)].join("\n");
  });
  write([...blocks, ...errors.map((e) => `error: ${e}`)].join("\n\n") || `No workflow in project ${project.name}.`);
  return errors.length ? 1 : 0;
}
