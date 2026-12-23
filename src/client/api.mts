// Client of the local engine, for the run commands (specs 06.05.00). Endpoints of inngest-cli 1.59.
import { requireDaemon } from "../daemon/control.mts";
import { ensureKeys } from "../engine/keys.mts";
import { NOTIFY_FUNCTION_ID } from "../events.mts";

export type RunStatus = "queued" | "running" | "completed" | "failed" | "cancelled" | "skipped";

export type Run = {
  id: string;
  /** "<project>/<workflow id>". */
  workflow: string;
  status: RunStatus;
  queuedAt?: string;
  startedAt?: string;
  endedAt?: string;
};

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

export type Client = {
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

export const isEnded = (status: RunStatus): boolean => status !== "queued" && status !== "running";

export class RunNotFoundError extends Error {
  constructor(runId: string) {
    super(`Run not found: ${runId}. See: aio ls`);
  }
}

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

export function createClient({ url, signingKey, eventKey, timeoutMs = 10_000 }: ClientOptions): Client {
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

/** Client of the running daemon; throws DaemonNotRunningError without one. */
export function connectDaemon(dataDir: string): Client {
  const { url } = requireDaemon(dataDir);
  if (!url) throw new Error("The aio daemon has no engine URL yet. See: aio daemon status");
  const { signingKey, eventKey } = ensureKeys(dataDir);
  return createClient({ url, signingKey, eventKey });
}
