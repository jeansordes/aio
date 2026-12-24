// aio status and aio cancel.
import { statusLines } from "../ui/status.mts";
import { parseArgs } from "./args.mts";
import type { CliContext } from "./main.mts";

export const STATUS_USAGE = `Usage: aio status [run]
Show the steps of a run, its pending approvals and questions, and its output or error.
Without a run ID: the latest run of the current project, or of any project.`;

export const CANCEL_USAGE = `Usage: aio cancel <run>
Cancel a run: no further step starts. A step already executing is not interrupted.`;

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
