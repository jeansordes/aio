// HTTP API of the local Inngest server (specs 06.05.00, 07.01.00). Endpoints of inngest-cli 1.59.
import { setTimeout as sleep } from "node:timers/promises";
import { RunNotFoundError, type EngineClient, type Run, type RunStatus } from "../../core/engine.mts";
import { NOTIFY_FUNCTION_ID, runEvent } from "./names.mts";
import { ensureKeys } from "./services/keys.mts";
import { inspectRun } from "./trace.mts";

export type Span = {
  name: string;
  status?: string;
  stepOp?: string;
  stepId?: string;
  startedAt?: string;
  queuedAt?: string;
  endedAt?: string;
  output?: unknown;
  children?: Span[];
};

export type InngestApi = {
  /** Base URL of the engine API and UI. */
  url: string;
  /** Returns the event ID. */
  send(name: string, data: unknown): Promise<string>;
  /** Runs started by an event; empty until the engine has scheduled them. */
  eventRunIds(eventId: string): Promise<string[]>;
  /** Most recent first. At most 100. */
  listRuns(limit: number): Promise<Run[]>;
  getRun(runId: string): Promise<Run | undefined>;
  /** Root span of the run; undefined until the engine has one. */
  trace(runId: string): Promise<Span | undefined>;
  /** Final output or error of an ended run. */
  output(runId: string): Promise<unknown>;
  cancel(runId: string): Promise<void>;
};

/** Run IDs are ULIDs: anything else never reaches a URL. */
export const isRunId = (value: string) => /^[0-9A-HJKMNP-TV-Z]{26}$/i.test(value);

type RawRun = {
  id: string;
  status: string;
  function?: { name?: string };
  queuedAt?: string;
  startedAt?: string;
  endedAt?: string;
};

const toRun = (raw: RawRun): Run => ({
  id: raw.id,
  workflow: raw.function?.name ?? "?",
  status: raw.status.toLowerCase() as RunStatus,
  queuedAt: raw.queuedAt,
  startedAt: raw.startedAt,
  endedAt: raw.endedAt,
});

export type ClientOptions = { url: string; signingKey: string; eventKey: string; timeoutMs?: number };

export function createApi({ url, signingKey, eventKey, timeoutMs = 10_000 }: ClientOptions): InngestApi {
  async function request(path: string, init: RequestInit = {}, missing: number[] = []): Promise<any> {
    let response: Response;
    let text: string;
    try {
      response = await fetch(`${url}${path}`, {
        ...init,
        headers: { Authorization: `Bearer ${signingKey}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
      text = await response.text();
    } catch (error) {
      const cause = (error as { cause?: Error }).cause?.message ?? (error as Error).message;
      throw new Error(`Cannot reach the aio engine at ${url} (${cause}). See: aio daemon status`);
    }
    if (missing.includes(response.status)) return undefined;
    // The path may contain the event key: it stays out of messages.
    if (!response.ok) throw new Error(`The aio engine answered ${response.status}: ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : {};
  }
  const id = encodeURIComponent;

  return {
    url,
    async send(name, data) {
      const body = await request(`/e/${id(eventKey)}`, { method: "POST", body: JSON.stringify({ name, data }) });
      return body.ids[0];
    },
    async eventRunIds(eventId) {
      const body = await request(`/v1/events/${id(eventId)}/runs`, {}, [404]);
      return (body?.data ?? []).map((run: { run_id: string }) => run.run_id);
    },
    async listRuns(limit) {
      // Without "from" the engine only looks at a recent window.
      const body = await request(`/v2/runs?from=1970-01-01T00:00:00Z&limit=100`);
      // Notification deliveries are internal runs, not workflow runs.
      return (body.data ?? []).map(toRun).filter((run: Run) => run.workflow !== NOTIFY_FUNCTION_ID).slice(0, limit);
    },
    async getRun(runId) {
      if (!isRunId(runId)) return undefined;
      const body = await request(`/v2/runs/${id(runId)}`, {}, [400, 404]);
      return body?.data ? toRun(body.data) : undefined;
    },
    async trace(runId) {
      const body = await request(`/v2/runs/${id(runId)}/trace?includeOutput=true`, {}, [404]);
      return body?.data?.rootSpan;
    },
    async output(runId) {
      const body = await request(`/v1/runs/${id(runId)}`, {}, [404]);
      return body?.data?.output;
    },
    async cancel(runId) {
      await request(`/v1/runs/${id(runId)}`, { method: "DELETE" });
    },
  };
}

export const uiUrl = (base: string, runId?: string) =>
  runId ? `${base}/run?runID=${encodeURIComponent(runId)}` : `${base}/runs`;

/** The EngineClient port on top of the HTTP API. */
export function createEngineClient(api: InngestApi): EngineClient {
  return {
    url: api.url,
    uiUrl: (runId) => uiUrl(api.url, runId),
    async startRun(project, workflowId, input, { timeoutMs = 30_000 } = {}) {
      const eventId = await api.send(runEvent(project, workflowId), input);
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const [runId] = await api.eventRunIds(eventId);
        if (runId) return runId;
        if (Date.now() > deadline) {
          throw new Error(`Event ${eventId} was sent but no run has started yet. See: aio ls and aio daemon status`);
        }
        await sleep(200);
      }
    },
    listRuns: (limit) => api.listRuns(limit),
    getRun: (runId) => api.getRun(runId),
    inspect: (runId) => inspectRun(api, runId),
    cancel: (runId) => api.cancel(runId),
    async signal(name, data) {
      await api.send(name, data);
    },
  };
}

/** Client of the engine started by the daemon of `dataDir`. */
export function engineClient(dataDir: string, url: string): EngineClient {
  const { signingKey, eventKey } = ensureKeys(dataDir);
  return createEngineClient(createApi({ url, signingKey, eventKey }));
}
