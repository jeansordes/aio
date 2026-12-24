// Plain text shared by the terminal interfaces (terminal UI and scripting commands).
import type { LogRecord } from "../logs/index.mts";
import { errorMessage, type Pending, type RunView, type StepView } from "../core/engine.mts";

/** Agent output and workflow messages are untrusted: no escape sequences reach the terminal. */
export const clean = (text: string): string =>
  text.replace(/\x1b(\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(\x07|\x1b\\)|.)/g, "").replace(/\t/g, "  ").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "");

export const oneLine = (text: string, limit = Infinity): string => {
  const line = clean(text).replace(/\s*\n\s*/g, " ").trim();
  return line.length > limit ? `${line.slice(0, Math.max(0, limit - 1))}…` : line;
};

const two = (n: number) => String(n).padStart(2, "0");

export function formatTime(iso: string | undefined): string {
  const date = new Date(iso ?? "");
  if (Number.isNaN(date.getTime())) return "-";
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
}

export function formatDuration(from: string | undefined, to: string | undefined, now = Date.now()): string {
  const start = Date.parse(from ?? "");
  if (Number.isNaN(start)) return "-";
  const seconds = Math.max(0, Math.floor(((to ? Date.parse(to) : now) - start) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m${two(seconds % 60)}s`;
  return `${Math.floor(seconds / 3600)}h${two(Math.floor((seconds % 3600) / 60))}m`;
}

export function table(rows: string[][]): string[] {
  const widths: number[] = [];
  for (const row of rows) row.forEach((cell, i) => (widths[i] = Math.max(widths[i] ?? 0, cell.length)));
  return rows.map((row) => row.map((cell, i) => cell.padEnd(widths[i]!)).join("  ").trimEnd());
}

export function stepLines(steps: StepView[], now = Date.now()): string[] {
  return table(
    steps.map((step) => [
      step.status,
      clean(step.name ?? "(step in progress)"),
      formatDuration(step.startedAt, step.endedAt, now),
      [step.attempts > 1 ? `${step.attempts} attempts` : "", oneLine(step.detail ?? "", 120)].filter(Boolean).join(", "),
    ]),
  ).map((line) => `  ${line}`);
}

export function pendingLines(runId: string, pending: Pending[]): string[] {
  return pending.flatMap((request) => [
    [`  ${request.kind} "${clean(request.stepId)}": ${oneLine(request.message)}${request.expiresAt ? ` (until ${formatTime(request.expiresAt)})` : ""}`],
    request.kind === "approval"
      ? [`    aio reply ${runId} approve --step ${clean(request.stepId)}`, `    aio reply ${runId} reject --step ${clean(request.stepId)}`]
      : [`    aio reply ${runId} answer "..." --step ${clean(request.stepId)}`],
  ].flat());
}

export function resultLines({ run, output }: RunView): string[] {
  if (run.status === "failed") return [`Error: ${clean(errorMessage(output) ?? JSON.stringify(output) ?? "unknown")}`];
  if (run.status !== "completed" || output === undefined) return [];
  const text = typeof output === "string" ? output : JSON.stringify(output, null, 2);
  return ["Output:", ...clean(text).split("\n").map((line) => `  ${line}`)];
}

export const statusOf = ({ run, pending }: Pick<RunView, "run" | "pending">): string => (pending.length ? "waiting" : run.status);

/** Lines of one agent log record; raw provider messages are left to the file. */
export function recordLines(record: LogRecord): string[] {
  const time = formatTime(record.ts).slice(11);
  const lines = (label: string, text = "") => {
    const [first = "", ...rest] = clean(text).replace(/\n+$/, "").split("\n");
    return [`${time} ${label}${first ? ` ${first}` : ""}`, ...rest.map((line) => `         ${line}`)];
  };
  switch (record.type) {
    case "start":
      return lines("start", `${record.harness} ${record.model} (${record.permissionMode}): ${oneLine(record.prompt, 200)}`);
    case "assistant_message":
      return lines("agent", record.text);
    case "tool_call":
      return lines("tool", `${record.name} ${oneLine(JSON.stringify(record.input) ?? "", 200)}`);
    case "command_execution":
      return lines("command", `${oneLine(record.command, 200)} [${record.status}${record.exitCode === undefined ? "" : ` ${record.exitCode}`}]`);
    case "file_change":
      return lines("files", `${record.changes.map((c) => `${c.kind} ${c.path}`).join(", ")}${record.status === "failed" ? " [failed]" : ""}`);
    case "error":
      return lines("error", record.message);
    case "usage":
      return lines("usage", `${record.usage.inputTokens} in, ${record.usage.outputTokens} out`);
    case "end":
      return record.outcome === "success"
        ? lines("end", `success in ${Math.round(record.durationMs / 1000)}s`)
        : lines("end", `${record.error.classification}: ${record.error.message}`);
    default:
      return [];
  }
}
