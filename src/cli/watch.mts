// aio watch: live view of a run (spec 06.05.02). It only reads: leaving it changes nothing.
import { setTimeout as sleep } from "node:timers/promises";
import { connectDaemon, isEnded, RunNotFoundError, type RunView } from "../client/connect.mts";
import { clean, formatDuration, oneLine, pendingLines, recordLines, resultLines, statusOf, stepLines } from "../client/format.mts";
import type { RunGraph } from "../graph/overlay.mts";
import { loadRunGraph } from "../graph/run.mts";
import { focusLines, graphRows } from "../graph/text.mts";
import { listRunLogs, readStepLog, type LogRecord } from "../logs/index.mts";
import { parseArgs } from "./args.mts";
import type { CliContext } from "./main.mts";
import { latestRun } from "./status.mts";

export const WATCH_USAGE = `Usage: aio watch [run]
Follow a run live: steps, the active agent's latest events and pending requests.
q or Ctrl-C leaves the view; the run goes on. Without a terminal, changes are printed.`;

export type AgentTail = { stepName: string; attempt: number; records: LogRecord[] };

/** The latest step log that is not finished, else the latest one. */
export async function activeAgent(dataDir: string, runId: string): Promise<AgentTail | undefined> {
  let latest: AgentTail | undefined;
  for (const { stepName, attempt } of (await listRunLogs(dataDir, runId)).toReversed()) {
    const records = await readStepLog(dataDir, runId, stepName, attempt);
    latest ??= { stepName, attempt, records };
    if (records.at(-1)?.type !== "end") return { stepName, attempt, records };
  }
  return latest;
}

/** A frame of at most `rows` lines of at most `columns` characters. */
export function renderFrame(
  view: RunView,
  agent: AgentTail | undefined,
  { columns, rows, now = Date.now(), notice, graph }: { columns: number; rows: number; now?: number; notice?: string; graph?: RunGraph },
): string[] {
  const { run, pending } = view;
  const fit = (line: string) => (line.length > columns ? `${line.slice(0, Math.max(0, columns - 1))}…` : line);
  const head = [
    `${clean(run.workflow)}  ${statusOf(view)}  ${formatDuration(run.startedAt ?? run.queuedAt, run.endedAt, now)}`,
    `run ${run.id}`,
  ];
  const foot = [...(notice ? [notice] : []), "q to quit (the run goes on)"];
  // Requests are wrapped, never cut: they hold the command to type.
  const wrap = (line: string) => line.match(new RegExp(`.{1,${Math.max(1, columns)}}`, "g")) ?? [""];
  const asks = pending.length ? ["", "Pending:", ...pendingLines(run.id, pending).flatMap(wrap)] : [];
  const result = resultLines(view);
  let room = Math.max(0, rows - head.length - foot.length - asks.length);

  // The latest steps win, and a third of the room (at least 3 lines) stays for the agent output.
  const stepRoom = Math.max(2, room - 1 - (agent ? Math.max(3, Math.floor(room / 3)) : 0));
  let steps: string[];
  if (graph) steps = focusLines(graphRows(graph, { now }), stepRoom);
  else {
    steps = stepLines(view.steps, now);
    if (steps.length > stepRoom) {
      const kept = Math.max(0, stepRoom - 1);
      steps = [`  … ${steps.length - kept} earlier step(s)`, ...(kept ? steps.slice(-kept) : [])];
    }
  }
  const body = graph || view.steps.length ? ["", ...steps] : ["", "No step yet."];
  room -= body.length;

  let tail: string[] = [];
  if (result.length) tail = ["", ...result].slice(0, Math.max(0, room));
  else if (agent && room > 2) {
    const lines = agent.records.flatMap(recordLines);
    tail = ["", `Agent ${clean(agent.stepName)} (attempt ${agent.attempt}):`, ...lines.slice(-(room - 2))];
  }
  return [...head, ...body, ...tail, ...asks, ...foot].slice(0, Math.max(1, rows)).map(fit);
}

export type Terminal = {
  isTTY?: boolean;
  columns?: number;
  rows?: number;
  write(text: string): unknown;
  on(event: "resize", listener: () => void): unknown;
  off(event: "resize", listener: () => void): unknown;
};

export type Keyboard = {
  isTTY?: boolean;
  setRawMode?(raw: boolean): unknown;
  on(event: "data", listener: (data: Buffer | string) => void): unknown;
  off(event: "data", listener: (data: Buffer | string) => void): unknown;
  resume(): unknown;
  pause(): unknown;
};

const ENTER = "\x1b[?1049h\x1b[?25l";
const LEAVE = "\x1b[?25h\x1b[?1049l";

export async function watchCommand(args: string[], context: CliContext): Promise<number> {
  const { dataDir, write } = context;
  const { positionals, help } = parseArgs(args, WATCH_USAGE);
  if (help) return write(WATCH_USAGE), 0;
  if (positionals.length > 1) throw new Error(WATCH_USAGE);
  const client = connectDaemon(dataDir);
  const runId = positionals[0] ?? (await latestRun(client, context));
  let view = await client.inspect(runId);

  const output: Terminal = context.stdout ?? process.stdout;
  const input: Keyboard = context.stdin ?? process.stdin;
  const interactive = Boolean(output.isTTY && input.isTTY);
  const stop = new AbortController();
  let redraw = new AbortController();
  const quit = () => stop.abort();
  const onKey = (data: Buffer | string) => {
    const key = String(data);
    if (key === "q" || key === "Q" || key === "\x03") quit();
  };
  const onResize = () => redraw.abort();

  process.on("SIGINT", quit);
  process.on("SIGTERM", quit);
  process.on("SIGHUP", quit);
  if (interactive) {
    output.write(ENTER);
    input.setRawMode?.(true);
    input.on("data", onKey);
    input.resume();
    output.on("resize", onResize);
  }

  let notice: string | undefined;
  let printed = new Set<string>();
  let logLines = 0;
  let logKey = "";
  try {
    while (!stop.signal.aborted) {
      const agent = await activeAgent(dataDir, runId);
      if (interactive) {
        const graph = await loadRunGraph(dataDir, view);
        const frame = renderFrame(view, agent, { columns: output.columns ?? 80, rows: output.rows ?? 24, notice, graph });
        output.write(`\x1b[H\x1b[2J${frame.join("\r\n")}`);
      } else {
        // Plain output: only what is new since the last pass, without running clocks.
        const state = [
          `status: ${statusOf(view)}`,
          ...view.steps.map((s) => `step ${clean(s.name ?? "(in progress)")}: ${s.status}${s.detail ? ` (${oneLine(s.detail, 120)})` : ""}`),
          ...pendingLines(runId, view.pending),
          ...(notice ? [notice] : []),
        ];
        for (const line of state) if (!printed.has(line)) write(line);
        printed = new Set(state);
        if (agent) {
          const key = `${agent.stepName}.${agent.attempt}`;
          const lines = agent.records.flatMap(recordLines);
          if (key !== logKey) [logKey, logLines] = [key, 0];
          for (const line of lines.slice(logLines)) write(`  ${clean(agent.stepName)} ${line}`);
          logLines = lines.length;
        }
      }
      if (isEnded(view.run.status)) break;

      redraw = new AbortController();
      await sleep(context.pollMs ?? 1000, undefined, { signal: AbortSignal.any([stop.signal, redraw.signal]) }).catch(() => {});
      if (stop.signal.aborted) break;
      try {
        view = await client.inspect(runId);
        notice = undefined;
      } catch (error) {
        if (error instanceof RunNotFoundError) throw error;
        // The daemon may be restarting.
        notice = oneLine((error as Error).message);
      }
    }
  } finally {
    if (interactive) {
      output.off("resize", onResize);
      input.off("data", onKey);
      input.setRawMode?.(false);
      input.pause();
      output.write(LEAVE);
    }
    process.off("SIGINT", quit);
    process.off("SIGTERM", quit);
    process.off("SIGHUP", quit);
  }
  // The alternate screen is gone: leave the outcome in the scrollback.
  if (interactive) {
    write([`Run ${runId}  ${clean(view.run.workflow)}: ${statusOf(view)}`, ...resultLines(view)].join("\n"));
  } else if (isEnded(view.run.status)) for (const line of resultLines(view)) write(line);
  return 0;
}
