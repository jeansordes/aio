// aio's web view (spec 08.03.00): a separate process over the application core, never inside the
// daemon. JSON API, live updates as server-sent events, and the page. It listens where the engine UI
// does (AIO_HOST) and has no authentication: never expose it publicly (Tailscale is fine).
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { hostname } from "node:os";
import { fileURLToPath } from "node:url";
import type { Aio, Reply } from "../app/service.mts";
import { isEnded, RunNotFoundError } from "../core/engine.mts";
import { recordLines } from "../ui/format.mts";
import { webBaseUrl } from "./address.mts";

export type WebOptions = {
  aio: Aio;
  host: string;
  port: number;
  /** Directory a workflow named "<id>" alone is looked up from. */
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** How often live pages are refreshed. */
  pollMs?: number;
  /** Stop once no page has asked anything for this long (background mode). */
  idleMs?: number;
};

export type WebServer = {
  url: string;
  /** Resolves when the server stopped by itself after `idleMs` without a page. */
  idle: Promise<void>;
  close(): Promise<void>;
};

/** Agent output sent to a page: the latest lines, already formatted. */
const AGENT_LINES = 400;

const asset = (name: string) => readFileSync(fileURLToPath(new URL(`./assets/${name}`, import.meta.url)), "utf8");

/**
 * A page of another site cannot read the API through a name of its own pointing here (DNS rebinding):
 * only IP addresses, localhost, this machine's name, Tailscale names and AIO_WEB_HOSTS are answered.
 */
export function allowedHost(header: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!header) return false;
  const name = header.replace(/:\d+$/, "").replace(/^\[|\]$/g, "").toLowerCase();
  if (/^[\d.]+$/.test(name) || name.includes(":")) return true;
  const machine = hostname().toLowerCase();
  const extra = (env.AIO_WEB_HOSTS ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
  return name === "localhost" || name === machine || name.startsWith(`${machine}.`) || name.endsWith(".ts.net") || extra.includes(name);
}

/**
 * Actions come from this page only: a JSON body cannot be sent by another site without a preflight
 * (never answered), and browsers say where a request comes from.
 */
export function sameOrigin(request: IncomingMessage): boolean {
  if (!/^application\/json\b/i.test(request.headers["content-type"] ?? "")) return false;
  const site = request.headers["sec-fetch-site"];
  if (site !== undefined && site !== "same-origin" && site !== "none") return false;
  const origin = request.headers.origin;
  if (origin === undefined) return true;
  try {
    return new URL(origin).host === request.headers.host;
  } catch {
    return false;
  }
}

const SECURITY_HEADERS = {
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex",
};

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function send(response: ServerResponse, status: number, type: string, body: string): void {
  response.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": type, "Cache-Control": "no-store" });
  response.end(body);
}
const json = (response: ServerResponse, status: number, value: unknown) => send(response, status, "application/json; charset=utf-8", JSON.stringify(value));

async function body(request: IncomingMessage, limit = 1_000_000): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, "Request too large.");
    chunks.push(chunk);
  }
  let value: unknown;
  try {
    value = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
  } catch {
    throw new HttpError(400, "The body must be JSON.");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new HttpError(400, "The body must be a JSON object.");
  return value as Record<string, unknown>;
}

const text = (value: unknown, name: string): string => {
  if (typeof value !== "string" || !value) throw new HttpError(400, `${name} is required.`);
  return value;
};
const optionalText = (value: unknown, name: string): string | undefined => {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new HttpError(400, `${name} must be text.`);
  return value;
};

function replyOf(data: Record<string, unknown>): Reply {
  if (data.kind === "approval") {
    if (data.decision !== "approve" && data.decision !== "reject") throw new HttpError(400, `decision must be "approve" or "reject".`);
    const comment = optionalText(data.comment, "comment");
    return { kind: "approval", decision: data.decision, ...(comment !== undefined && { comment }) };
  }
  if (data.kind === "question") return { kind: "question", answer: text(data.answer, "answer") };
  throw new HttpError(400, 'kind must be "approval" or "question".');
}

export async function startWebServer(options: WebOptions): Promise<WebServer> {
  const { aio, host, port, cwd, env = process.env, pollMs = 1000, idleMs } = options;
  const files: Record<string, [string, string]> = {
    "/app.js": ["text/javascript; charset=utf-8", asset("app.js")],
    "/app.css": ["text/css; charset=utf-8", asset("app.css")],
  };
  const page = asset("index.html");

  // ---- What the pages show -------------------------------------------------------------------

  async function runPayload(runId: string) {
    const { view, graph } = await aio.run(runId);
    const agent = await aio.activeAgent(runId).catch(() => undefined);
    const engineUrl = await aio.engineUrl(runId).catch(() => undefined);
    return {
      view,
      graph: graph ?? null,
      ended: isEnded(view.run.status),
      agent: agent ? { stepName: agent.stepName, attempt: agent.attempt, lines: agent.records.flatMap(recordLines).slice(-AGENT_LINES) } : null,
      engineUrl: engineUrl ?? null,
    };
  }

  async function workflowPayload(project: string, id: string) {
    const key = `${project}/${id}`;
    const graph = aio.workflowGraph(key);
    const runs = aio.daemon().state === "running" ? await aio.runsOf(key).catch(() => []) : [];
    const entry = aio.projects().find((p) => p.name === project)?.workflows.find((w) => w.key === key);
    return { key, graph, runs, file: entry?.file ?? graph.file };
  }

  /** The payload of a page: the same for a GET and for its live updates. */
  function payloadOf(path: string): (() => Promise<unknown>) | undefined {
    if (path === "/api/overview") return () => aio.overview();
    const run = /^\/api\/runs\/([^/]+)$/.exec(path);
    if (run) return () => runPayload(decodeURIComponent(run[1]!));
    const workflow = /^\/api\/workflows\/([^/]+)\/([^/]+)$/.exec(path);
    if (workflow) return () => workflowPayload(decodeURIComponent(workflow[1]!), decodeURIComponent(workflow[2]!));
    return undefined;
  }

  // ---- Live updates ----------------------------------------------------------------------------

  const streams = new Set<ServerResponse>();
  let lastActivity = Date.now();

  /** Sends the payload of `path` each time it changes, until the page goes away. */
  function stream(request: IncomingMessage, response: ServerResponse, load: () => Promise<unknown>): void {
    response.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", Connection: "keep-alive" });
    response.write("retry: 3000\n\n");
    streams.add(response);
    let closed = false;
    let last = "";
    let quiet = 0;
    request.on("close", () => {
      closed = true;
      streams.delete(response);
      lastActivity = Date.now();
    });
    void (async () => {
      while (!closed) {
        let event: string;
        try {
          event = `data: ${JSON.stringify(await load())}\n\n`;
        } catch (error) {
          const status = error instanceof RunNotFoundError ? 404 : 502;
          event = `event: failure\ndata: ${JSON.stringify({ status, error: error instanceof Error ? error.message : String(error) })}\n\n`;
        }
        if (closed) break;
        if (event !== last) {
          response.write(event);
          last = event;
          quiet = 0;
        } else if (++quiet * pollMs >= 15_000) {
          // Keeps proxies and phones from closing an idle stream.
          response.write(": still here\n\n");
          quiet = 0;
        }
        await new Promise((resolve) => setTimeout(resolve, pollMs));
      }
    })();
  }

  // ---- Requests --------------------------------------------------------------------------------

  async function action(path: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!sameOrigin(request)) throw new HttpError(403, "Actions are accepted from the aio page only.");
    const data = await body(request);
    if (path === "/api/daemon/start") {
      await aio.startDaemon();
      return json(response, 200, { daemon: aio.daemon() });
    }
    if (path === "/api/runs") {
      const runId = await aio.start(text(data.workflow, "workflow"), data.input ?? {}, { cwd });
      return json(response, 200, { runId });
    }
    const reply = /^\/api\/runs\/([^/]+)\/reply$/.exec(path);
    if (reply) {
      const runId = decodeURIComponent(reply[1]!);
      return json(response, 200, await aio.reply(runId, replyOf(data), optionalText(data.stepId, "stepId")));
    }
    const cancel = /^\/api\/runs\/([^/]+)\/cancel$/.exec(path);
    if (cancel) return json(response, 200, { outcome: await aio.cancel(decodeURIComponent(cancel[1]!)) });
    throw new HttpError(404, "Not found.");
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    lastActivity = Date.now();
    if (!allowedHost(request.headers.host, env)) return send(response, 421, "text/plain; charset=utf-8", "Unknown host name. Add it to AIO_WEB_HOSTS.");
    const url = new URL(request.url ?? "/", "http://aio");
    const path = url.pathname;
    if (request.method === "POST" && path.startsWith("/api/")) return action(path, request, response);
    if (request.method !== "GET" && request.method !== "HEAD") throw new HttpError(405, "Method not allowed.");
    if (path === "/api/health") return json(response, 200, { aio: true });
    if (files[path]) return send(response, 200, files[path]![0], files[path]![1]);
    if (path === "/api/events") {
      const load = payloadOf(url.searchParams.get("path") ?? "");
      if (!load) throw new HttpError(404, "No live updates for this address.");
      return stream(request, response, load);
    }
    if (path.startsWith("/api/")) {
      const load = payloadOf(path);
      if (!load) throw new HttpError(404, "Not found.");
      return json(response, 200, await load());
    }
    if (path === "/" || /^\/runs\/[^/]+$/.test(path) || /^\/workflows\/[^/]+\/[^/]+$/.test(path)) {
      return send(response, 200, "text/html; charset=utf-8", page);
    }
    return send(response, 404, "text/plain; charset=utf-8", "Not found.");
  }

  const server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      const status = error instanceof HttpError ? error.status : error instanceof RunNotFoundError ? 404 : request.method === "POST" ? 400 : 502;
      if (!response.headersSent) json(response, status, { error: error instanceof Error ? error.message : String(error) });
      else response.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  let timer: NodeJS.Timeout | undefined;
  const close = () =>
    new Promise<void>((resolve) => {
      clearInterval(timer);
      for (const response of streams) response.end();
      server.close(() => resolve());
      server.closeAllConnections();
    });
  const idle = new Promise<void>((resolve) => {
    if (idleMs === undefined) return;
    timer = setInterval(() => {
      if (!streams.size && Date.now() - lastActivity > idleMs) void close().then(resolve);
    }, Math.min(30_000, idleMs));
    timer.unref();
  });
  const address = server.address();
  return { url: webBaseUrl(host, typeof address === "object" && address ? address.port : port), idle, close };
}
