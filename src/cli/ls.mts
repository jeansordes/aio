// aio ls: projects, their workflows and the recent runs.
import { basename } from "node:path";
import type { RunEntry } from "../app/service.mts";
import { isEnded } from "../core/engine.mts";
import { clean, formatDuration, formatTime, table } from "../ui/format.mts";
import { parseArgs } from "./args.mts";
import type { CliContext } from "./main.mts";

export const LS_USAGE = `Usage: aio ls [--limit <1-100>]
List the registered projects, their workflows and the recent runs (default 15).`;

/** A running run with an unanswered request is shown as waiting. */
export const runStatus = (run: RunEntry): string => (!isEnded(run.status) && run.pending ? "waiting" : run.status);

export async function lsCommand(args: string[], { aio, write }: CliContext): Promise<number> {
  const { positionals, values, help } = parseArgs(args, LS_USAGE, { values: ["--limit"] });
  if (help) return write(LS_USAGE), 0;
  const limit = Number(values.get("--limit") ?? 15);
  if (positionals.length || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error(LS_USAGE);

  const { daemon, projects, runs, error } = await aio().overview({ limit });
  write("Workflows");
  if (!projects.length) write("  No project registered. Run aio ls in a directory containing .aio/.");
  for (const project of projects) {
    write(`  ${project.name}  ${project.root}`);
    for (const workflow of project.workflows) write(`    ${clean(workflow.key)}  (${basename(workflow.file)})`);
    for (const failed of project.errors) write(`    failed to load ${basename(failed.file)}: ${clean(failed.message)}`);
    for (const file of project.files) write(`    file ${basename(file)}`);
    if (!project.workflows.length && !project.errors.length && !project.files.length) write("    no workflow");
  }

  write("");
  write("Recent runs");
  if (daemon.state !== "running") return write("  Unavailable: the aio daemon is not running. Start it with: aio daemon start"), 0;
  if (error) throw new Error(error);
  if (!runs.length) return write("  No run yet."), 0;
  const rows = runs.map((run) => [
    run.id,
    clean(run.workflow),
    runStatus(run),
    formatTime(run.startedAt ?? run.queuedAt),
    formatDuration(run.startedAt ?? run.queuedAt, run.endedAt),
  ]);
  for (const line of table([["RUN", "WORKFLOW", "STATUS", "STARTED", "DURATION"], ...rows])) write(`  ${line}`);
  return 0;
}
