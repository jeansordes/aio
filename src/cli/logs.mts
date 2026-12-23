// aio logs: the agent event logs of a run (spec 06.05.01).
import type { LogRecord } from "../logs/layout.mts";
import { safeName } from "../logs/layout.mts";
import { clean, recordLines } from "../ui/format.mts";
import { parseArgs } from "./args.mts";
import type { CliContext } from "./main.mts";

export const LOGS_USAGE = `Usage: aio logs <run> [step] [-f|--follow]
Print the agent logs of a run, step by step. With --follow, keep printing until the run ends.`;

export async function logsCommand(args: string[], context: CliContext): Promise<number> {
  const { aio, write } = context;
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
    const logs = await aio().logs(runId, wanted);
    for (const { stepName, attempt, records } of logs) for (const record of records) print(stepName, attempt, record);
    if (!logs.length) write(`No agent log for run ${runId}${step === undefined ? "" : `, step ${clean(step)}`}.`);
    return 0;
  }

  const stop = new AbortController();
  const onSignal = () => stop.abort();
  process.on("SIGINT", onSignal);
  try {
    for await (const { stepName, attempt, record } of aio().followLogs(runId, { signal: stop.signal, everyMs: context.pollMs ?? 1000 })) {
      if (wanted === undefined || stepName === wanted) print(stepName, attempt, record);
    }
  } finally {
    process.off("SIGINT", onSignal);
  }
  return 0;
}
