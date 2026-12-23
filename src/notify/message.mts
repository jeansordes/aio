// The notification payload (v2 fields, plus the run id). Built from run metadata only:
// workflow inputs, results, prompts and transcripts are never read.
import { hostname } from "node:os";
import type { NotificationEvent } from "./config.mts";

export type Notice = {
  event: NotificationEvent;
  project: string;
  workflow: string;
  runId?: string | undefined;
  /** Error, approval message or question. */
  reason?: string | undefined;
  request?: { kind: "approval" | "question"; stepId: string } | undefined;
};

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
};

export const MAX_REASON = 300;

export function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/** One printable line, bounded. */
const oneLine = (value: string) => truncate(value.replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, " ").trim(), MAX_REASON);

export function buildPayload({ event, project, workflow, runId, reason, request }: Notice, machine = hostname()): Payload {
  // An error may carry command or agent output after its first line.
  const short = request ? reason : reason?.trim().split("\n")[0];
  const commands = !runId || !request
    ? []
    : request.kind === "approval"
      ? [`Approve: aio approve ${runId} ${request.stepId}`, `Reject: aio reject ${runId} ${request.stepId}`]
      : [`Answer: aio answer ${runId} ${request.stepId} "<text>"`];
  return {
    event,
    timestamp: new Date().toISOString(),
    machine,
    project,
    workflow,
    node: request?.stepId ?? "",
    run: runId ?? "",
    title: `aio: ${event}`,
    message: [
      `${project}/${workflow} — ${event}`,
      `Machine: ${machine}${runId ? ` | Run: ${runId}` : ""}`,
      ...(short ? [oneLine(short)] : []),
      ...commands,
    ].join("\n").slice(0, 1000),
  };
}
