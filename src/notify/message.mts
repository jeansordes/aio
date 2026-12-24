// The notification payload (v2 fields, plus the run id). Built from run metadata only:
// workflow inputs, results, prompts and transcripts are never read.
import { hostname } from "node:os";
import type { RunNotice } from "../core/engine.mts";
import type { NotificationEvent } from "./config.mts";

/** Error, approval message or question in `reason`. */
export type Notice = RunNotice;

export type Payload = {
  event: NotificationEvent;
  timestamp: string;
  machine: string;
  project: string;
  workflow: string;
  /** Step ID of a pending request, otherwise empty. */
  node: string;
  run: string;
  title: string;
  message: string;
  /** Number of the reminder of an unanswered request, 0 the first time. */
  reminder: number;
  /** The run in the aio web view, when notifications.webUrl is set. */
  url?: string;
};

export const MAX_REASON = 300;

export function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/** One printable line, bounded. */
const oneLine = (value: string) => truncate(value.replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, " ").trim(), MAX_REASON);

/** `webUrl`: the web view address, already resolved. */
export function buildPayload({ event, project, workflow, runId, reason, request, reminder = 0 }: Notice, machine = hostname(), webUrl?: string): Payload {
  const url = webUrl === undefined ? undefined : runId ? `${webUrl}/runs/${encodeURIComponent(runId)}` : webUrl;
  // An error may carry command or agent output after its first line.
  const short = request ? reason : reason?.trim().split("\n")[0];
  const commands = !runId || !request
    ? []
    : request.kind === "approval"
      ? [`Approve: aio reply ${runId} approve --step ${request.stepId}`, `Reject: aio reply ${runId} reject --step ${request.stepId}`]
      : [`Answer: aio reply ${runId} answer "<text>" --step ${request.stepId}`];
  return {
    event,
    timestamp: new Date().toISOString(),
    machine,
    project,
    workflow,
    node: request?.stepId ?? "",
    run: runId ?? "",
    reminder,
    title: reminder ? `aio: reminder, ${event}` : `aio: ${event}`,
    message: [
      `${project}/${workflow} — ${event}${reminder ? ` (reminder ${reminder}, still waiting)` : ""}`,
      `Machine: ${machine}${runId ? ` | Run: ${runId}` : ""}`,
      ...(short ? [oneLine(short)] : []),
      ...(url ? [`Open: ${url}`] : []),
      ...commands,
    ].join("\n").slice(0, 1000),
    ...(url && { url }),
  };
}
