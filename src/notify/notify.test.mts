import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { loadNotifications, parseNotifications } from "./config.mts";
import { deliver } from "./deliver.mts";
import { createNotifier, noticeOf, notify, PENDING_EVENT } from "./index.mts";
import { buildPayload, MAX_REASON } from "./message.mts";

const temporary = mkdtempSync(join(tmpdir(), "aio-notify-"));
after(() => rmSync(temporary, { recursive: true, force: true }));

function configHome(name: string, yaml: string): NodeJS.ProcessEnv {
  mkdirSync(join(temporary, name, "aio"), { recursive: true });
  writeFileSync(join(temporary, name, "aio", "config.yaml"), yaml);
  return { XDG_CONFIG_HOME: join(temporary, name) };
}

async function server(t: TestContext, handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const instance = createServer(handler);
  await new Promise<void>((resolve) => instance.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    instance.closeAllConnections();
    instance.close();
  });
  return `http://127.0.0.1:${(instance.address() as { port: number }).port}`;
}

const body = async (req: IncomingMessage) => {
  let text = "";
  for await (const chunk of req) text += chunk;
  return text;
};

const target = { name: "hook", type: "webhook" as const, url: "http://127.0.0.1:1" };
const payload = buildPayload({ event: "completed", project: "p", workflow: "w", runId: "R" }, "box");

test("loads the v2 configuration file, maps v2 events and rejects invalid ones", () => {
  const env = configHome("v2", "harnesses: {}\nnotifications:\n  targets:\n    - { name: phone, type: ntfy, url: '${URL}' }\n");
  const config = loadNotifications(env)!;
  assert.deepEqual([...config.events].sort(), ["approval_required", "completed", "failed"]);
  assert.equal(config.timeoutMs, 3000);
  assert.deepEqual([...parseNotifications({ targets: [], events: ["started", "resumed", "cancelled"] })!.events], ["started", "cancelled"]);
  assert.equal(loadNotifications({ XDG_CONFIG_HOME: join(temporary, "absent") }), undefined);
  assert.equal(loadNotifications(configHome("none", "harnesses: {}\n")), undefined);
  assert.throws(() => parseNotifications({ targets: [], events: ["stdout"] }), /invalid events/);
  assert.throws(() => parseNotifications({ targets: [], timeoutMs: 0 }), /timeoutMs/);
  assert.throws(() => parseNotifications({ targets: [{ name: "push", type: "pushover" }] }), /token and user/);
  assert.throws(
    () => loadNotifications(configHome("bad", "notifications: { token: secret-x\n")),
    (error: Error) => /not valid YAML/.test(error.message) && !error.message.includes("secret-x"),
  );
});

test("maps engine events to aio workflow notices", () => {
  assert.deepEqual(noticeOf({ name: "aio/run.my.app.ship", data: {} }), { event: "started", project: "my.app", workflow: "ship" });
  const finished = (function_id: string, status: string, trigger = "aio/run.demo.flow") =>
    noticeOf({ name: "inngest/function.finished", data: { function_id, run_id: "R", _inngest: { status }, event: { name: trigger }, error: { message: "boom" }, result: "a transcript" } });
  assert.deepEqual(finished("aio-demo/flow", "Completed"), { event: "completed", project: "demo", workflow: "flow", runId: "R" });
  assert.deepEqual(finished("aio-demo/flow", "Failed"), { event: "failed", project: "demo", workflow: "flow", runId: "R", reason: "boom" });
  assert.equal(finished("aio-demo/flow", "Cancelled")!.event, "cancelled");
  // Never about itself, nor about functions that are not workflows.
  assert.equal(finished("aio-aio/notifications", "Completed"), undefined);
  assert.equal(finished("aio-aio-idle", "Completed", "aio/idle"), undefined);
  assert.equal(noticeOf({ name: "inngest/function.failed", data: {} }), undefined);
  const pending = noticeOf({ name: PENDING_EVENT, data: { runId: "R", stepId: "ship", kind: "approval", message: "Ship?" } })!;
  assert.equal(pending.event, "approval_required");
  assert.deepEqual(pending.request, { kind: "approval", stepId: "ship" });
});

test("messages give the command to answer and bound the reason", () => {
  const approval = buildPayload({ event: "approval_required", project: "p", workflow: "w", runId: "R", reason: `Ship it?\n${"x".repeat(2000)}`, request: { kind: "approval", stepId: "ship" } }, "box");
  assert.match(approval.message, /p\/w — approval_required\nMachine: box \| Run: R\nShip it\? x+…\nApprove: aio approve R ship\nReject: aio reject R ship$/);
  assert.equal(approval.message.split("\n")[2]!.length, MAX_REASON);
  assert.equal(approval.node, "ship");
  const question = buildPayload({ event: "approval_required", project: "p", workflow: "w", runId: "R", reason: "Which?", request: { kind: "question", stepId: "name" } }, "box");
  assert.match(question.message, /Which\?\nAnswer: aio answer R name "<text>"$/);
  const failed = buildPayload({ event: "failed", project: "p", workflow: "w", runId: "R", reason: "Script failed\nagent output: private" }, "box");
  assert.match(failed.message, /Script failed$/);
  assert.doesNotMatch(failed.message, /private/);
});

test("delivers to every target type", async (t) => {
  const received: { path: string; headers: IncomingMessage["headers"]; body: string }[] = [];
  const url = await server(t, async (req, res) => {
    received.push({ path: req.url!, headers: req.headers, body: await body(req) });
    res.end('{"status":1}');
  });
  const config = parseNotifications({ targets: [
    { name: "generic", type: "webhook", url: `${url}/json`, headers: { Authorization: "Bearer ${AUTH}" } },
    { name: "phone", type: "ntfy", url: `${url}/topic` },
    { name: "chat", type: "discord", url: `${url}/discord` },
    { name: "push", type: "pushover", url: `${url}/pushover`, token: "${TOKEN}", user: "${USER_KEY}" },
  ] })!;
  const results = await deliver(config, payload, { AUTH: "a", TOKEN: "t", USER_KEY: "u" });
  assert.ok(results.every((r) => r.status === "accepted"), JSON.stringify(results));
  const at = (path: string) => received.find((r) => r.path === path)!;
  assert.equal(at("/json").headers.authorization, "Bearer a");
  assert.deepEqual(JSON.parse(at("/json").body), payload);
  assert.equal(at("/topic").headers.title, "aio: completed");
  assert.equal(at("/topic").body, payload.message);
  assert.deepEqual(JSON.parse(at("/discord?wait=true").body).allowed_mentions, { parse: [] });
  assert.equal(new URLSearchParams(at("/pushover").body).get("token"), "t");
});

test("a failing target is reported without secrets and does not affect the others", async (t) => {
  const url = await server(t, (req, res) => {
    if (req.url === "/stall") return;
    if (req.url === "/redirect") return void res.writeHead(302, { Location: "/ok" }).end();
    if (req.url === "/reject") return void res.writeHead(429).end("secret-response");
    res.end('{"status":0}');
  });
  const config = parseNotifications({ timeoutMs: 150, targets: [
    ...["reject", "redirect", "stall", "ok"].map((name) => ({ name, type: "webhook", url: `${url}/${name}` })),
    { name: "push", type: "pushover", url: `${url}/p`, token: "secret-t", user: "secret-u" },
    { name: "missing", type: "ntfy", url: "${MISSING}" },
  ] })!;
  const results = await deliver(config, payload, {});
  assert.deepEqual(results.map((r) => `${r.target}:${r.status}`), ["reject:failed", "redirect:failed", "stall:failed", "ok:accepted", "push:failed", "missing:failed"]);
  assert.equal(results[2]!.detail, "request timed out");
  assert.doesNotMatch(JSON.stringify(results), /secret-|http:|MISSING/);
});

test("notifying filters events, logs failures and never throws", async () => {
  const logs: string[] = [];
  const config = parseNotifications({ events: ["completed"], targets: [target] })!;
  const finished = (status: string) => ({ name: "inngest/function.finished", data: { function_id: "aio-p/w", run_id: "R", _inngest: { status }, event: { name: "aio/run.p.w" } } });
  await notify(config, finished("Failed"), "self", {}, (m) => logs.push(m));
  assert.deepEqual(logs, []);
  await notify(config, finished("Completed"), "self", {}, (m) => logs.push(m));
  assert.deepEqual(logs, ["Notification hook (completed) failed: request rejected or network unavailable."]);
  await notify(config, { name: PENDING_EVENT }, "self", {}, (m) => logs.push(m));
  assert.equal(logs.at(-1), "Notification failed unexpectedly.");
});

test("registers only the triggers of selected events, without retries", () => {
  const inngest = { createFunction: (options: any) => options } as any;
  const create = (events: string) => createNotifier({ inngest, log: () => {}, env: configHome(events, `notifications:\n  events: [${events}]\n  targets: [{ name: a, type: ntfy, url: 'http://x' }]\n`) }) as any;
  const all = create("started, paused, completed");
  assert.equal(all.retries, 0);
  assert.deepEqual(all.triggers.map((t: any) => t.event), ["aio/run.*", "aio/pending", "inngest/function.finished"]);
  assert.deepEqual(create("started").triggers, [{ event: "aio/run.*" }]);
  assert.equal(create("resumed"), undefined);
  const logs: string[] = [];
  assert.equal(createNotifier({ inngest, log: (m) => logs.push(m), env: configHome("invalid", "notifications: { targets: 1 }\n") }), undefined);
  assert.match(logs[0]!, /targets must be an array/);
});
