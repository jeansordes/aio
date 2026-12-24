// The MCP server over a fake core: protocol, tools, live following and what it refuses (spec 08.04.00).
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import type { Aio } from "../app/service.mts";
import type { RunView } from "../core/engine.mts";
import { changes, createMcpServer, serveMcp } from "./server.mts";

const view = (status: string, steps: RunView["steps"] = [], pending: RunView["pending"] = []): RunView =>
  ({ run: { id: "R1", workflow: "demo/goal", status, startedAt: "2026-12-24T10:00:00.000Z" }, steps, pending }) as RunView;

function fakeAio() {
  const calls: unknown[][] = [];
  let current = view("running", [{ name: "plan", status: "completed", attempts: 1 }]);
  const aio = {
    overview: async () => ({
      daemon: { state: "running" },
      projects: [{ name: "demo", root: "/p/demo", workflows: [{ key: "demo/goal", project: "demo", id: "goal", file: "/p/demo/.aio/workflows/goal.ts", warnings: [] }], errors: [], files: [] }],
      runs: [
        { id: "R0", workflow: "demo/goal", status: "completed", pending: 0 },
        { id: "R1", workflow: "demo/goal", status: "running", pending: 1 },
      ],
    }),
    run: async (runId: string) => {
      if (runId !== "R1") throw new Error(`Run not found: ${runId}`);
      return { view: current };
    },
    activeAgent: async () => ({ stepName: "write", attempt: 1, records: [{ type: "assistant_message", ts: "2026-12-24T10:00:00.000Z", text: "Writing the tests" }] }),
    logs: async () => [],
    start: async (...args: unknown[]) => (calls.push(["start", ...args]), "R2"),
    cancel: async (...args: unknown[]) => (calls.push(["cancel", ...args]), "cancelled"),
    reply: async (...args: unknown[]) => (calls.push(["reply", ...args]), { stepId: "ship", received: true }),
    projectGraphs: () => ({ project: { name: "demo", root: "/p/demo" }, graphs: [], errors: [] }),
  };
  return { aio: aio as unknown as Aio, calls, set: (next: RunView) => (current = next) };
}

function server(options: { allowReply?: boolean } = {}) {
  const fake = fakeAio();
  const sent: any[] = [];
  const mcp = createMcpServer(fake.aio, { cwd: "/p/demo", version: "1.2.3", pollMs: 10, ...options }, (message) => void sent.push(message));
  const ask = async (id: number, method: string, params?: object) => {
    await mcp.receive(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params && { params }) }));
    return sent.find((m) => m.id === id);
  };
  const call = async (id: number, name: string, args: object = {}) => (await ask(id, "tools/call", { name, arguments: args })).result;
  return { ...fake, mcp, sent, ask, call };
}

test("initialize negotiates the protocol version and lists the tools", async () => {
  const { ask } = server();
  const init = await ask(1, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  assert.equal(init.result.protocolVersion, "2025-03-26");
  assert.deepEqual(init.result.serverInfo, { name: "aio", version: "1.2.3" });
  assert.equal((await ask(2, "initialize", { protocolVersion: "1999-01-01" })).result.protocolVersion, "2025-06-18");
  const names = (await ask(3, "tools/list")).result.tools.map((t: any) => t.name);
  assert.deepEqual(names, ["aio_overview", "aio_run", "aio_wait", "aio_logs", "aio_graph", "aio_start", "aio_cancel"]);
  assert.deepEqual((await ask(4, "ping")).result, {});
  assert.equal((await ask(5, "resources/list")).error.code, -32601);
});

test("replies stay with the user unless allowed", async () => {
  const { ask, call, calls } = server({ allowReply: true });
  assert.ok((await ask(1, "tools/list")).result.tools.some((t: any) => t.name === "aio_reply"));
  assert.match((await call(2, "aio_reply", { run: "R1", reply: "reject", text: "not yet" })).content[0].text, /Replied to "ship"/);
  assert.deepEqual(calls, [["reply", "R1", { kind: "approval", decision: "reject", comment: "not yet" }, undefined]]);
  const refused = server();
  assert.equal((await refused.ask(3, "tools/call", { name: "aio_reply", arguments: { run: "R1", reply: "approve" } })).error.code, -32602);
});

test("tools show the core's views and act through it", async () => {
  const { call, calls } = server();
  const overview = (await call(1, "aio_overview")).content[0].text;
  assert.match(overview, /In progress[^\n]*\n {2}R1 {2}demo\/goal {2}waiting for you \(1\)/);
  assert.match(overview, /Workflows[^\n]*\n {2}demo\/goal/);
  const run = (await call(2, "aio_run", { run: "R1" })).content[0].text;
  assert.match(run, /Run R1 {2}demo\/goal/);
  assert.match(run, /agent Writing the tests/);
  assert.match((await call(3, "aio_start", { workflow: "goal", input: { goal: "x" } })).content[0].text, /Started run R2/);
  assert.match((await call(4, "aio_cancel", { run: "R1" })).content[0].text, /Cancelled run R1/);
  assert.deepEqual(calls, [["start", "goal", { goal: "x" }, { cwd: "/p/demo" }], ["cancel", "R1"]]);
  // Errors go to the model as tool results.
  const missing = await call(5, "aio_run", { run: "R9" });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /Run not found: R9/);
  assert.equal((await call(6, "aio_start", { workflow: "goal", input: [1] })).isError, true);
});

test("aio_wait returns as soon as the run changes, and says what changed", async () => {
  const { mcp, sent, set } = server();
  const done = mcp.receive(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "aio_wait", arguments: { run: "R1", timeoutSeconds: 30 } } }));
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(sent.length, 0);
  set(view("running", [{ name: "plan", status: "completed", attempts: 1 }, { name: "review", status: "waiting", attempts: 1 }], [
    { kind: "approval", stepId: "review", message: "Ship it?", ready: true },
  ]));
  await done;
  const text = sent[0].result.content[0].text;
  assert.match(text, /Changes:\n {2}step review: waiting\n {2}waiting for the user: approval "review": Ship it\?/);
  assert.match(text, /aio reply R1 approve --step review/);
});

test("aio_wait on an ended run answers at once; a timeout says nothing changed", async () => {
  const { call, set } = server();
  set(view("completed"));
  assert.match((await call(1, "aio_wait", { run: "R1" })).content[0].text, /already ended \(completed\)/);
  set(view("running"));
  assert.match((await call(2, "aio_wait", { run: "R1", timeoutSeconds: 1 })).content[0].text, /No change in 1s; the run is running/);
});

test("a cancelled aio_wait gets no answer; notifications and bad input are handled", async () => {
  const { mcp, sent } = server();
  const done = mcp.receive(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "aio_wait", arguments: { run: "R1", timeoutSeconds: 30 } } }));
  await mcp.receive(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 7 } }));
  await done;
  await mcp.receive(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
  assert.equal(sent.length, 0);
  await mcp.receive("{not json");
  assert.equal(sent[0].error.code, -32700);
});

test("changes lists new steps, status changes and answered requests", () => {
  const before = view("running", [{ name: "a", status: "running", attempts: 1 }], [{ kind: "question", stepId: "q", message: "?", ready: true }]);
  const after = view("failed", [{ name: "a", status: "failed", attempts: 2, detail: "boom" }]);
  assert.deepEqual(changes(before, after), ["run: running → failed", "step a: running → failed, attempt 2 (boom)", 'answered: question "q"']);
});

test("serves line-delimited JSON-RPC on streams until the input ends", async () => {
  const { aio } = fakeAio();
  const input = new PassThrough();
  const output = new PassThrough();
  let text = "";
  output.on("data", (chunk) => (text += chunk));
  const serving = serveMcp(aio, { cwd: "/", version: "1" }, input, output);
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })}\n`);
  input.end(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "aio_overview", arguments: {} } })}\n`);
  await serving;
  const messages = text.trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(messages.map((m) => m.id).sort(), [1, 2]);
});
