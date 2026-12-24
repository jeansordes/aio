// The web view over a fake core: routes, actions, live updates and what it refuses (spec 08.03.00).
import assert from "node:assert/strict";
import { request } from "node:http";
import { test } from "node:test";
import type { Aio, Overview } from "../app/service.mts";
import { allowedHost, startWebServer } from "./server.mts";

function fakeAio() {
  const calls: unknown[][] = [];
  let overview: Overview = { daemon: { state: "running" }, projects: [], runs: [] };
  const aio = {
    overview: async () => overview,
    daemon: () => overview.daemon,
    projects: () => [],
    run: async (runId: string) => {
      if (runId !== "R1") throw Object.assign(new Error(`No run ${runId}.`), { name: "RunNotFoundError" });
      return { view: { run: { id: "R1", workflow: "demo/goal", status: "running" }, steps: [], pending: [] } };
    },
    activeAgent: async () => ({ stepName: "write", attempt: 1, records: [{ type: "assistant_message", ts: "2026-12-24T10:00:00.000Z", text: "Hello" }] }),
    engineUrl: async (runId: string) => `http://engine/run/${runId}`,
    start: async (...args: unknown[]) => (calls.push(["start", ...args]), "R2"),
    reply: async (...args: unknown[]) => (calls.push(["reply", ...args]), { stepId: "ok", received: true }),
    cancel: async (...args: unknown[]) => (calls.push(["cancel", ...args]), "cancelled"),
    startDaemon: async () => void calls.push(["startDaemon"]),
  };
  return { aio: aio as unknown as Aio, calls, setOverview: (next: Overview) => (overview = next) };
}

async function serve() {
  const fake = fakeAio();
  const server = await startWebServer({ aio: fake.aio, host: "127.0.0.1", port: 0 as number, cwd: "/p/demo", pollMs: 20 });
  return { ...fake, server };
}

/** Port 0 asks for any free port: read it back from the URL. */
type Answer = { status: number; type: string; body: string };
function call(url: string, path: string, { method = "GET", headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: unknown } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = request(`${url}${path}`, { method, headers: { ...(body !== undefined && { "Content-Type": "application/json" }), ...headers } }, (res) => {
      let text = "";
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, type: String(res.headers["content-type"]), body: text }));
    });
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

test("host names of other sites are refused, local and tailnet ones answered", () => {
  assert.equal(allowedHost("127.0.0.1:8290", {}), true);
  assert.equal(allowedHost("localhost:8290", {}), true);
  assert.equal(allowedHost("box.tail1234.ts.net", {}), true);
  assert.equal(allowedHost("evil.example", {}), false);
  assert.equal(allowedHost("aio.lan", { AIO_WEB_HOSTS: "aio.lan" }), true);
  assert.equal(allowedHost(undefined, {}), false);
});

test("pages, health and the core's views are served", async () => {
  const { server } = await serve();
  try {
    assert.match((await call(server.url, "/")).body, /<main id="main">/);
    assert.match((await call(server.url, "/runs/R1")).type, /text\/html/);
    assert.deepEqual(JSON.parse((await call(server.url, "/api/health")).body), { aio: true });
    assert.equal(JSON.parse((await call(server.url, "/api/overview")).body).daemon.state, "running");
    const run = JSON.parse((await call(server.url, "/api/runs/R1")).body);
    assert.equal(run.ended, false);
    assert.equal(run.engineUrl, "http://engine/run/R1");
    assert.match(run.agent.lines[0], /agent Hello/);
    assert.equal((await call(server.url, "/api/nothing")).status, 404);
    assert.equal((await call(server.url, "/", { headers: { Host: "evil.example" } })).status, 421);
  } finally {
    await server.close();
  }
});

test("actions go to the core, from the page only", async () => {
  const { server, calls } = await serve();
  try {
    const started = await call(server.url, "/api/runs", { method: "POST", body: { workflow: "demo/goal", input: { goal: "x" } } });
    assert.deepEqual(JSON.parse(started.body), { runId: "R2" });
    await call(server.url, "/api/runs/R1/reply", { method: "POST", body: { kind: "approval", decision: "reject", comment: "no", stepId: "review" } });
    await call(server.url, "/api/runs/R1/reply", { method: "POST", body: { kind: "question", answer: "blue" } });
    await call(server.url, "/api/runs/R1/cancel", { method: "POST", body: {} });
    await call(server.url, "/api/daemon/start", { method: "POST", body: {} });
    assert.deepEqual(calls, [
      ["start", "demo/goal", { goal: "x" }, { cwd: "/p/demo" }],
      ["reply", "R1", { kind: "approval", decision: "reject", comment: "no" }, "review"],
      ["reply", "R1", { kind: "question", answer: "blue" }, undefined],
      ["cancel", "R1"],
      ["startDaemon"],
    ]);

    const invalid = await call(server.url, "/api/runs/R1/reply", { method: "POST", body: { kind: "approval", decision: "maybe" } });
    assert.equal(invalid.status, 400);
    // A form of another site cannot send JSON, nor claim to come from here.
    const form = await call(server.url, "/api/runs/R1/cancel", { method: "POST", headers: { "Content-Type": "text/plain" } });
    assert.equal(form.status, 403);
    const foreign = await call(server.url, "/api/runs/R1/cancel", { method: "POST", body: {}, headers: { Origin: "http://evil.example" } });
    assert.equal(foreign.status, 403);
    const crossSite = await call(server.url, "/api/runs/R1/cancel", { method: "POST", body: {}, headers: { "Sec-Fetch-Site": "cross-site" } });
    assert.equal(crossSite.status, 403);
    assert.equal(calls.length, 5);
  } finally {
    await server.close();
  }
});

test("live updates are sent when what a page shows changes", async () => {
  const { server, setOverview } = await serve();
  const controller = new AbortController();
  try {
    const response = await fetch(`${server.url}/api/events?path=${encodeURIComponent("/api/overview")}`, { signal: controller.signal });
    assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
    const reader = response.body!.getReader();
    let text = "";
    const until = async (pattern: RegExp) => {
      while (!pattern.test(text)) text += new TextDecoder().decode((await reader.read()).value);
    };
    await until(/"state":"running"/);
    setOverview({ daemon: { state: "stopped" }, projects: [], runs: [] });
    await until(/"state":"stopped"/);
    assert.equal(text.match(/^data:/gm)?.length, 2);
  } finally {
    controller.abort();
    await server.close();
  }
});

test("a background web view stops once no page is open", async () => {
  const { aio } = fakeAio();
  const server = await startWebServer({ aio, host: "127.0.0.1", port: 0, cwd: "/", idleMs: 50 });
  await server.idle;
});
