// aio status and aio cancel.
import type { RunView } from "../core/engine.mts";
import type { RunGraph } from "../graph/overlay.mts";
import { graphLines } from "../ui/graph.mts";
import { clean, formatDuration, formatTime, pendingLines, resultLines, statusOf, stepLines } from "../ui/format.mts";
import { parseArgs } from "./args.mts";
import type { CliContext } from "./main.mts";

export const STATUS_USAGE = `Usage: aio status [run]
Show the steps of a run, its pending approvals and questions, and its output or error.
Without a run ID: the latest run of the current project, or of any project.`;

export const CANCEL_USAGE = `Usage: aio cancel <run>
Cancel a run: no further step starts. A step already executing is not interrupted.`;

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

export async function statusCommand(args: string[], { aio, cwd, write }: CliContext): Promise<number> {
  const { positionals, help } = parseArgs(args, STATUS_USAGE);
  if (help) return write(STATUS_USAGE), 0;
  if (positionals.length > 1) throw new Error(STATUS_USAGE);
  const { view, graph } = await aio().run(positionals[0] ?? (await aio().latestRun(cwd)));
  write(statusLines(view, Date.now(), graph).join("\n"));
  return 0;
}

export async function cancelCommand(args: string[], { aio, write }: CliContext): Promise<number> {
  const { positionals, help } = parseArgs(args, CANCEL_USAGE);
  if (help) return write(CANCEL_USAGE), 0;
  const [runId, ...rest] = positionals;
  if (!runId || rest.length) throw new Error(CANCEL_USAGE);
  const outcome = await aio().cancel(runId);
  write(outcome === "cancelled" ? `Cancelled run ${runId}.` : `Cancellation of run ${runId} requested; it has not stopped yet.`);
  return 0;
}
