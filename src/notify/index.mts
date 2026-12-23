// The internal notifier function (spec 06.07.01): engine events in, notifications out.
import { setTimeout as sleep } from "node:timers/promises";
import type { Inngest } from "inngest";
import { loadNotifications, type NotificationConfig, type NotificationEvent } from "./config.mts";
import { deliver } from "./deliver.mts";
import { NOTIFY_FUNCTION_ID, PENDING_EVENT, type PendingEventData } from "./events.mts";
import { buildPayload, type Notice } from "./message.mts";

export { NOTIFY_FUNCTION_ID, PENDING_EVENT } from "./events.mts";

const APP_ID = "aio";
const RUN_EVENT = "aio/run.";
/** The engine prefixes function IDs with the app ID. */
const OWN_FUNCTION = `${APP_ID}-${NOTIFY_FUNCTION_ID}`;
const FINISHED = "inngest/function.finished";
const ENDINGS: Record<string, NotificationEvent> = { Completed: "completed", Failed: "failed", Cancelled: "cancelled" };

export type IncomingEvent = { id?: string; name: string; data?: any };

/** "project/workflow" or "aio/run.project.workflow": workflow IDs have no dot or slash. */
function split(value: string, separator: string): { project: string; workflow: string } | undefined {
  const at = value.lastIndexOf(separator);
  if (at <= 0 || at === value.length - 1) return;
  return { project: value.slice(0, at), workflow: value.slice(at + 1) };
}

/** What an engine event means; undefined for anything that is not about an aio workflow. */
export function noticeOf({ name, data }: IncomingEvent): Notice | undefined {
  if (name.startsWith(RUN_EVENT)) {
    const names = split(name.slice(RUN_EVENT.length), ".");
    return names && { event: "started", ...names };
  }
  if (name === PENDING_EVENT) {
    const { runId, stepId, kind, message } = data as PendingEventData;
    // The event names the run only: the workflow is looked up.
    return { event: "approval_required", project: "?", workflow: "?", runId, reason: message, request: { kind, stepId } };
  }
  // "finished" covers failures and cancellations too: the specific system events would duplicate it.
  if (name !== FINISHED) return;
  const functionId = String(data?.function_id ?? "");
  if (functionId === OWN_FUNCTION || !String(data?.event?.name ?? "").startsWith(RUN_EVENT)) return;
  const names = split(functionId.slice(`${APP_ID}-`.length), "/");
  const event = ENDINGS[data?._inngest?.status] ?? (data?.error ? "failed" : "completed");
  return names && {
    event,
    ...names,
    runId: data.run_id,
    ...(event === "failed" && { reason: String(data.error?.message ?? data.result?.message ?? "") }),
  };
}

async function engineGet(path: string, env: NodeJS.ProcessEnv): Promise<any> {
  const { INNGEST_BASE_URL: url, INNGEST_SIGNING_KEY: key } = env;
  if (!url || !key) return;
  try {
    const response = await fetch(`${url}${path}`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(2000),
    });
    return response.ok ? await response.json() : undefined;
  } catch {
    return;
  }
}

/** Project and workflow of a run; undefined when the engine cannot tell. */
async function workflowOfRun(runId: string, env: NodeJS.ProcessEnv) {
  const body = await engineGet(`/v2/runs/${encodeURIComponent(runId)}`, env);
  return split(String(body?.data?.function?.name ?? ""), "/");
}

/**
 * The run started by an event, which the event does not name. Null when the event started no
 * workflow (unknown ID), undefined when the engine cannot tell.
 */
export async function startedRunId(eventId: string, ownRunId: string, env: NodeJS.ProcessEnv, tries = 10): Promise<string | null | undefined> {
  for (let i = 0; i < tries; i++) {
    if (i) await sleep(300);
    const body = await engineGet(`/v1/events/${encodeURIComponent(eventId)}/runs`, env);
    if (!body) return;
    const run = (body.data as { run_id: string }[] | undefined)?.find((r) => r.run_id !== ownRunId);
    if (run) return run.run_id;
  }
  return null;
}

export type NotifierOptions = {
  inngest: Inngest.Any;
  env?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
};

/** Sends one notification. Failures are logged, never thrown. */
export async function notify(
  config: NotificationConfig,
  event: IncomingEvent,
  ownRunId: string,
  env: NodeJS.ProcessEnv,
  log: (message: string) => void,
): Promise<void> {
  try {
    const notice = noticeOf(event);
    if (!notice || !config.events.has(notice.event)) return;
    if (notice.event === "started" && event.id) {
      const runId = await startedRunId(event.id, ownRunId, env);
      if (runId === null) return;
      notice.runId = runId;
    }
    if (notice.event === "approval_required") Object.assign(notice, await workflowOfRun(notice.runId!, env));
    for (const result of await deliver(config, buildPayload(notice), env)) {
      if (result.status === "failed") log(`Notification ${result.target} (${notice.event}) failed: ${result.detail}.`);
    }
  } catch {
    log("Notification failed unexpectedly.");
  }
}

/** The function to register in the worker; undefined when nothing is to be notified. */
export function createNotifier({ inngest, env = process.env, log = console.error }: NotifierOptions) {
  let config: NotificationConfig | undefined;
  try {
    config = loadNotifications(env);
  } catch (error) {
    log((error as Error).message);
    return;
  }
  if (!config?.targets.length || !config.events.size) return;
  const { events } = config;
  // Only what is selected is subscribed to: each delivery is a run of its own in the engine.
  const triggers = [
    ...(events.has("started") ? [{ event: `${RUN_EVENT}*` }] : []),
    ...(events.has("approval_required") ? [{ event: PENDING_EVENT }] : []),
    ...(["completed", "failed", "cancelled"] as const).some((name) => events.has(name))
      ? [{ event: FINISHED, if: `event.data.function_id != '${OWN_FUNCTION}' && event.data.event.name.startsWith('${RUN_EVENT}')` }]
      : [],
  ];
  if (!triggers.length) return;
  const settings = config;
  return inngest.createFunction(
    { id: NOTIFY_FUNCTION_ID, name: NOTIFY_FUNCTION_ID, retries: 0, triggers },
    ({ event, runId }: any) => notify(settings, event, runId, env, log),
  );
}
