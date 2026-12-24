// aio graph: the shape of workflows, read from their source without running them (spec 06.08.00).
import { overlayRun } from "../graph/overlay.mts";
import { graphLines, warningLines } from "../ui/graph.mts";
import { parseArgs } from "./args.mts";
import type { CliContext } from "./main.mts";

export const GRAPH_USAGE = `Usage: aio graph [workflow]
Show the steps, conditions and loops of the workflows of the current project, or of one
(<id> or <project>/<id>), read from their source without running them. Warnings name what
the graph cannot show.`;

export async function graphCommand(args: string[], { aio, cwd, write }: CliContext): Promise<number> {
  const { positionals, help } = parseArgs(args, GRAPH_USAGE);
  if (help) return write(GRAPH_USAGE), 0;
  if (positionals.length > 1) throw new Error(GRAPH_USAGE);
  const { project, graphs, errors } = aio().projectGraphs(positionals[0], cwd);
  const blocks = graphs.map((graph) => {
    const lines = graph.nodes.length ? graphLines(overlayRun(graph, undefined), { run: false }) : ["  (no step found)"];
    return [`${project.name}/${graph.workflow}  (${graph.file}:${graph.line})`, ...lines, ...warningLines(graph)].join("\n");
  });
  write([...blocks, ...errors.map((e) => `error: ${e}`)].join("\n\n") || `No workflow in project ${project.name}.`);
  return errors.length ? 1 : 0;
}
