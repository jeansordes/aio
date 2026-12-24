// Run lifecycle notices from Inngest events (specs 06.07.01, 07.01.00): one internal function
// subscribed to the selected events turns them into notices for the lifecycle handler.
import { setTimeout as sleep } from "node:timers/promises";
import type { Inngest } from "inngest";
import type { LifecycleHandler, RunNotice, RunNoticeEvent } from "../../core/engine.mts";
import { PENDING_EVENT, type PendingEventData } from "../../events.mts";
import { APP_ID, NOTIFY_FUNCTION_ID, RUN_EVENT_PREFIX } from "./names.mts";

/** The engine prefixes function IDs with the app ID. */
const OWN_FUNCTION = `${APP_ID}-${NOTIFY_FUNCTION_ID}`;
const FINISHED = "inngest/function.finished";
const ENDINGS: Record<string, RunNoticeEvent> = { Completed: "completed", Failed: "failed", Cancelled: "cancelled" };

export type IncomingEvent = { id?: string; name: string; data?: any };

/** "project/workflow" or "aio/run.project.workflow": workflow IDs have no dot or slash. */
function split(value: string, separator: string): { project: string; workflow: string } | undefined {
  const at = value.lastIndexOf(separator);
  if (at <= 0 || at === value.length - 1) return;
  return { project: value.slice(0, at), workflow: value.slice(at + 1) };
}

/** What an engine event means; undefined for anything that is not about an aio workflow. */
export function noticeOf({ name, data }: IncomingEvent): RunNotice | undefined {
  if (name.startsWith(RUN_EVENT_PREFIX)) {
    const names = split(name.slice(RUN_EVENT_PREFIX.length), ".");
    return names && { event: "started", ...names };
  }
  if (name === PENDING_EVENT) {
    const { runId, stepId, kind, message, reminder } = data as PendingEventData;
    // The event names the run only: the workflow is looked up.
    return {
      event: "approval_required", project: "?", workflow: "?", runId, reason: message, request: { kind, stepId },
      ...(typeof reminder === "number" && reminder > 0 && { reminder }),
    };
  }
  // "finished" covers failures and cancellations too: the specific system events would duplicate it.
  if (name !== FINISHED) return;
  const functionId = String(data?.function_id ?? "");
  if (functionId === OWN_FUNCTION || !String(data?.event?.name ?? "").startsWith(RUN_EVENT_PREFIX)) return;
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

/** The notice of an event, completed with what the event does not say; undefined to skip it. */
export async function resolveNotice(
  event: IncomingEvent,
  ownRunId: string,
  events: ReadonlySet<RunNoticeEvent>,
  env: NodeJS.ProcessEnv,
): Promise<RunNotice | undefined> {
  const notice = noticeOf(event);
  if (!notice || !events.has(notice.event)) return;
  if (notice.event === "started" && event.id) {
    const runId = await startedRunId(event.id, ownRunId, env);
    if (runId === null) return;
    if (runId) notice.runId = runId;
  }
  if (notice.event === "approval_required") Object.assign(notice, await workflowOfRun(notice.runId!, env));
  return notice;
}

/** The internal function to register; undefined when no selected event needs one. */
export function lifecycleFunction(
  inngest: Inngest.Any,
  handler: LifecycleHandler,
  { env = process.env, log = console.error }: { env?: NodeJS.ProcessEnv; log?: (message: string) => void } = {},
) {
  const { events } = handler;
  // Only what is selected is subscribed to: each delivery is a run of its own in the engine.
  const triggers = [
    ...(events.has("started") ? [{ event: `${RUN_EVENT_PREFIX}*` }] : []),
    ...(events.has("approval_required") ? [{ event: PENDING_EVENT }] : []),
    ...(["completed", "failed", "cancelled"] as const).some((name) => events.has(name))
      ? [{ event: FINISHED, if: `event.data.function_id != '${OWN_FUNCTION}' && event.data.event.name.startsWith('${RUN_EVENT_PREFIX}')` }]
      : [],
  ];
  if (!triggers.length) return;
  return inngest.createFunction(
    { id: NOTIFY_FUNCTION_ID, name: NOTIFY_FUNCTION_ID, retries: 0, triggers },
    async ({ event, runId }: any) => {
      try {
        const notice = await resolveNotice(event, runId, events, env);
        if (notice) await handler.handle(notice);
      } catch {
        log("Notification failed unexpectedly.");
      }
    },
  );
}
