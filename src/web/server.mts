// aio's web view (spec 06.08.02): runs laid over their workflow graph, served by the daemon next to the
// engine UI. Read-only; it listens where the engine UI does (AIO_HOST), never publicly without Tailscale.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { hostname } from "node:os";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isEnded, RunNotFoundError, type EngineClient } from "../core/engine.mts";
import { overlayRun } from "../graph/overlay.mts";
import { loadRunGraph } from "../graph/run.mts";
import { readCurrentGraph } from "../graph/store.mts";
import type { LoadedWorkflow } from "../worker/load.mts";

export const DEFAULT_WEB_PORT = 8290;

export function webPortFromEnv(env: NodeJS.ProcessEnv): number {
  const value = env.AIO_PORT_WEB;
  if (value === undefined || value === "") return DEFAULT_WEB_PORT;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`AIO_PORT_WEB must be a port number, got "${value}".`);
  return port;
}

export type WebOptions = {
  dataDir: string;
  host: string;
  port: number;
  client: EngineClient;
  /** Workflows loaded by the current worker. */
  workflows: () => LoadedWorkflow[];
  env?: NodeJS.ProcessEnv;
};

export type WebServer = { url: string; close(): Promise<void> };

/** Web view address of a run, or of the home page. */
export const webUrl = (base: string, runId?: string): string => (runId ? `${base}/runs/${encodeURIComponent(runId)}` : base);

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

const SECURITY_HEADERS = {
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex",
};

function send(response: ServerResponse, status: number, type: string, body: string): void {
  response.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": type, "Cache-Control": "no-store" });
  response.end(body);
}
const json = (response: ServerResponse, status: number, value: unknown) => send(response, status, "application/json; charset=utf-8", JSON.stringify(value));

export async function startWebServer(options: WebOptions): Promise<WebServer> {
  const { dataDir, host, port, client, workflows, env = process.env } = options;
  const files: Record<string, [string, string]> = {
    "/app.js": ["text/javascript; charset=utf-8", asset("app.js")],
    "/app.css": ["text/css; charset=utf-8", asset("app.css")],
  };
  const page = asset("index.html");

  async function api(path: string, url: URL, response: ServerResponse): Promise<void> {
    if (path === "/api/runs") {
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit")) || 30));
      const workflow = url.searchParams.get("workflow");
      const runs = (await client.listRuns(100)).filter((run) => !workflow || run.workflow === workflow).slice(0, limit);
      return json(response, 200, { runs });
    }
    const run = /^\/api\/runs\/([^/]+)$/.exec(path);
    if (run) {
      try {
        const view = await client.inspect(decodeURIComponent(run[1]!));
        const graph = await loadRunGraph(dataDir, view);
        return json(response, 200, { view, graph: graph ?? null, ended: isEnded(view.run.status), engineUrl: client.uiUrl(view.run.id) });
      } catch (error) {
        if (error instanceof RunNotFoundError) return json(response, 404, { error: error.message });
        throw error;
      }
    }
    if (path === "/api/workflows") {
      return json(response, 200, {
        workflows: workflows().map(({ id, file, graphWarnings }) => ({ key: id, file, warnings: graphWarnings ?? [] })),
      });
    }
    const workflow = /^\/api\/workflows\/([^/]+)\/([^/]+)$/.exec(path);
    if (workflow) {
      const key = `${decodeURIComponent(workflow[1]!)}/${decodeURIComponent(workflow[2]!)}`;
      const graph = readCurrentGraph(dataDir, key);
      if (!graph) return json(response, 404, { error: `No graph for workflow ${key}.` });
      return json(response, 200, { key, graph: overlayRun(graph, undefined) });
    }
    return json(response, 404, { error: "Not found." });
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!allowedHost(request.headers.host, env)) return send(response, 421, "text/plain; charset=utf-8", "Unknown host name. Add it to AIO_WEB_HOSTS.");
    if (request.method !== "GET" && request.method !== "HEAD") return send(response, 405, "text/plain; charset=utf-8", "Read-only.");
    const url = new URL(request.url ?? "/", "http://aio");
    const path = url.pathname;
    if (files[path]) return send(response, 200, files[path]![0], files[path]![1]);
    if (path.startsWith("/api/")) return api(path, url, response);
    if (path === "/" || /^\/runs\/[^/]+$/.test(path) || /^\/workflows\/[^/]+\/[^/]+$/.test(path)) {
      return send(response, 200, "text/html; charset=utf-8", page);
    }
    return send(response, 404, "text/plain; charset=utf-8", "Not found.");
  }

  const server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      if (!response.headersSent) json(response, 502, { error: error instanceof Error ? error.message : String(error) });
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
  const shown = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  return {
    url: `http://${shown.includes(":") ? `[${shown}]` : shown}:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
