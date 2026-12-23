// aio logs: the agent event logs of a run (spec 06.05.01).
import { setTimeout as sleep } from "node:timers/promises";
import { connectDaemon, isEnded, RunNotFoundError } from "../client/connect.mts";
import { clean, recordLines } from "../client/format.mts";
import { followRunLogs, listRunLogs, readStepLog, safeName, type LogRecord } from "../logs/index.mts";
import { daemonRunning } from "../daemon/state.mts";
import { parseArgs } from "./args.mts";
import type { CliContext } from "./main.mts";

export const LOGS_USAGE = `Usage: aio logs <run> [step] [-f|--follow]
Print the agent logs of a run, step by step. With --follow, keep printing until the run ends.`;

export async function logsCommand(args: string[], context: CliContext): Promise<number> {
  const { dataDir, write } = context;
  const { positionals, flags, help } = parseArgs(args, LOGS_USAGE, { flags: ["-f", "--follow"] });
  if (help) return write(LOGS_USAGE), 0;
  const [runId, step, ...rest] = positionals;
  if (!runId || rest.length) throw new Error(LOGS_USAGE);
  const wanted = step === undefined ? undefined : safeName(step);

  let header = "";
  const print = (stepName: string, attempt: number, record: LogRecord) => {
    const lines = recordLines(record);
    if (!lines.length) return;
    const title = `== ${clean(stepName)} (attempt ${attempt})`;
    if (title !== header) write((header = title));
    for (const line of lines) write(line);
  };

  if (!flags.size) {
    const logs = (await listRunLogs(dataDir, runId)).filter((log) => wanted === undefined || log.stepName === wanted);
    for (const { stepName, attempt } of logs) {
      for (const record of await readStepLog(dataDir, runId, stepName, attempt)) print(stepName, attempt, record);
    }
    if (logs.length) return 0;
    if (daemonRunning(dataDir) && !(await connectDaemon(dataDir).getRun(runId))) throw new RunNotFoundError(runId);
    write(`No agent log for run ${runId}${step === undefined ? "" : `, step ${clean(step)}`}.`);
    return 0;
  }

  const client = connectDaemon(dataDir);
  if (!(await client.getRun(runId))) throw new RunNotFoundError(runId);
  const stop = new AbortController();
  const onSignal = () => stop.abort();
  process.on("SIGINT", onSignal);
  // The logs do not say when a run is over: the engine does.
  const watcher = (async () => {
    while (!stop.signal.aborted) {
      const run = await client.getRun(runId);
      // Time to read what was written last.
      const ended = run && isEnded(run.status);
      await sleep(ended ? 600 : (context.pollMs ?? 1000), undefined, { signal: stop.signal }).catch(() => {});
      if (ended) return stop.abort();
    }
  })();
  let failure: unknown;
  watcher.catch((error) => {
    failure = error;
    stop.abort();
  });
  try {
    for await (const { stepName, attempt, record } of followRunLogs(dataDir, runId, { signal: stop.signal })) {
      if (wanted === undefined || stepName === wanted) print(stepName, attempt, record);
    }
  } finally {
    stop.abort();
    process.off("SIGINT", onSignal);
  }
  await watcher;
  if (failure) throw failure;
  return 0;
}
