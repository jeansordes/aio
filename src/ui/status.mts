// A run as text: steps (over the graph when there is one), pending requests and result.
// Shared by aio status and the MCP server.
import type { RunView } from "../core/engine.mts";
import type { RunGraph } from "../graph/overlay.mts";
import { clean, formatDuration, formatTime, pendingLines, resultLines, statusOf, stepLines } from "./format.mts";
import { graphLines } from "./graph.mts";

/** With a graph, the steps are shown in it (spec 06.08.01); without one, as a list. */
export function statusLines(view: RunView, now = Date.now(), graph?: RunGraph): string[] {
  const { run, steps, pending } = view;
  const stepPart = graph ? ["Steps:", ...graphLines(graph, { now })] : steps.length ? ["Steps:", ...stepLines(steps, now)] : ["Steps: none yet"];
  return [
    `Run ${run.id}  ${clean(run.workflow)}`,
    `Status: ${statusOf(view)}  (started ${formatTime(run.startedAt ?? run.queuedAt)}, ${formatDuration(run.startedAt ?? run.queuedAt, run.endedAt, now)})`,
    ...stepPart,
    ...(pending.length ? ["Pending:", ...pendingLines(run.id, pending)] : []),
    ...resultLines(view),
  ];
}
