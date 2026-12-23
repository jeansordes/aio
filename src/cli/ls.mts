// aio ls: projects, their workflows and the recent runs.
import { basename } from "node:path";
import { connectDaemon, isEnded, type Client, type Run } from "../client/api.mts";
import { clean, formatDuration, formatTime, table } from "../client/format.mts";
import { analyzeTrace } from "../client/view.mts";
import { daemonRunning } from "../daemon/state.mts";
import { listProjects } from "../projects/registry.mts";
import { workflowFiles } from "../worker/load.mts";
import { parseArgs } from "./args.mts";
import type { CliContext } from "./main.mts";

export const LS_USAGE = `Usage: aio ls [--limit <1-100>]
List the registered projects, their workflows and the recent runs (default 15).`;

/** A running run with an unanswered request is shown as waiting. */
async function displayStatus(client: Client, run: Run): Promise<string> {
  if (isEnded(run.status)) return run.status;
  return analyzeTrace(run, await client.trace(run.id)).pending.length ? "waiting" : run.status;
}

export async function lsCommand(args: string[], { dataDir, write }: CliContext): Promise<number> {
  const { positionals, values, help } = parseArgs(args, LS_USAGE, { values: ["--limit"] });
  if (help) return write(LS_USAGE), 0;
  const limit = Number(values.get("--limit") ?? 15);
  if (positionals.length || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error(LS_USAGE);

  const state = daemonRunning(dataDir);
  const projects = listProjects(dataDir);
  write("Workflows");
  if (!projects.length) write("  No project registered. Run aio ls in a directory containing .aio/.");
  for (const project of projects) {
    write(`  ${project.name}  ${project.root}`);
    const loaded = state?.worker?.workflows.filter((w) => w.project === project.name) ?? [];
    const errors = state?.worker?.errors.filter((e) => e.project === project.name) ?? [];
    for (const workflow of loaded) write(`    ${clean(workflow.id)}  (${basename(workflow.file)})`);
    for (const error of errors) write(`    failed to load ${basename(error.file)}: ${clean(error.message)}`);
    // Without a worker report, the files are all that is known.
    if (!loaded.length && !errors.length) {
      const files = workflowFiles(project.root);
      for (const file of files) write(`    file ${basename(file)}`);
      if (!files.length) write("    no workflow");
    }
  }

  write("");
  write("Recent runs");
  if (!state) return write("  Unavailable: the aio daemon is not running. Start it with: aio daemon start"), 0;
  const client = connectDaemon(dataDir);
  const runs = await client.listRuns(limit);
  if (!runs.length) return write("  No run yet."), 0;
  const rows = await Promise.all(
    runs.map(async (run) => [
      run.id,
      clean(run.workflow),
      await displayStatus(client, run),
      formatTime(run.startedAt ?? run.queuedAt),
      formatDuration(run.startedAt ?? run.queuedAt, run.endedAt),
    ]),
  );
  for (const line of table([["RUN", "WORKFLOW", "STATUS", "STARTED", "DURATION"], ...rows])) write(`  ${line}`);
  return 0;
}
