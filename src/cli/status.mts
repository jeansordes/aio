// aio status and aio cancel.
import { setTimeout as sleep } from "node:timers/promises";
import { connectDaemon, isEnded, RunNotFoundError, type Client } from "../client/api.mts";
import { clean, formatDuration, formatTime, pendingLines, resultLines, statusOf, stepLines } from "../client/format.mts";
import { loadRunView, type RunView } from "../client/view.mts";
import { findProjectRoot, listProjects } from "../projects/registry.mts";
import { parseArgs } from "./args.mts";
import type { CliContext } from "./main.mts";

export const STATUS_USAGE = `Usage: aio status [run]
Show the steps of a run, its pending approvals and questions, and its output or error.
Without a run ID: the latest run of the current project, or of any project.`;

export const CANCEL_USAGE = `Usage: aio cancel <run>
Cancel a run: no further step starts. A step already executing is not interrupted.`;

export async function latestRun(client: Client, { cwd, dataDir }: CliContext): Promise<string> {
  const root = findProjectRoot(cwd);
  const project = listProjects(dataDir).find((p) => p.root === root)?.name;
  const run = (await client.listRuns(100)).find((r) => !project || r.workflow.startsWith(`${project}/`));
  if (!run) throw new Error(project ? `No run yet in project ${project}.` : "No run yet.");
  return run.id;
}

export function statusLines(view: RunView, now = Date.now()): string[] {
  const { run, steps, pending } = view;
  return [
    `Run ${run.id}  ${clean(run.workflow)}`,
    `Status: ${statusOf(view)}  (started ${formatTime(run.startedAt ?? run.queuedAt)}, ${formatDuration(run.startedAt ?? run.queuedAt, run.endedAt, now)})`,
    ...(steps.length ? ["Steps:", ...stepLines(steps, now)] : ["Steps: none yet"]),
    ...(pending.length ? ["Pending:", ...pendingLines(run.id, pending)] : []),
    ...resultLines(view),
  ];
}

export async function statusCommand(args: string[], context: CliContext): Promise<number> {
  const { positionals, help } = parseArgs(args, STATUS_USAGE);
  if (help) return context.write(STATUS_USAGE), 0;
  if (positionals.length > 1) throw new Error(STATUS_USAGE);
  const client = connectDaemon(context.dataDir);
  const view = await loadRunView(client, positionals[0] ?? (await latestRun(client, context)));
  context.write(statusLines(view).join("\n"));
  return 0;
}

export async function cancelCommand(args: string[], context: CliContext): Promise<number> {
  const { positionals, help } = parseArgs(args, CANCEL_USAGE);
  if (help) return context.write(CANCEL_USAGE), 0;
  const [runId, ...rest] = positionals;
  if (!runId || rest.length) throw new Error(CANCEL_USAGE);
  const client = connectDaemon(context.dataDir);
  let run = await client.getRun(runId);
  if (!run) throw new RunNotFoundError(runId);
  if (isEnded(run.status)) throw new Error(`Run ${runId} has already ended (${run.status}).`);
  await client.cancel(runId);
  const deadline = Date.now() + (context.waitMs ?? 10_000);
  while (!isEnded(run.status) && Date.now() < deadline) {
    await sleep(200);
    run = (await client.getRun(runId)) ?? run;
  }
  if (run.status === "cancelled") context.write(`Cancelled run ${runId}.`);
  else if (isEnded(run.status)) throw new Error(`Run ${runId} ended before it could be cancelled (${run.status}).`);
  else context.write(`Cancellation of run ${runId} requested; it has not stopped yet.`);
  return 0;
}
