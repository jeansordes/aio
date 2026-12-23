// The run commands against a fake engine that answers like inngest-cli 1.59.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { processRef } from "../daemon/proc.mts";
import { scheduleLogPruning } from "../daemon/retention.mts";
import { retentionFromEnv } from "../daemon/settings.mts";
import { stateFile, writeState } from "../daemon/state.mts";
import { ensureKeys } from "../adapters/inngest/services/keys.mts";
import { withEventLog } from "../logs/index.mts";
import { createFakeHarness } from "../harness/index.mts";
import { registerProject } from "../projects/registry.mts";
import { runV3, type CliContext } from "./main.mts";
import { renderFrame } from "./watch.mts";

const temporary = realpathSync(mkdtempSync(join(tmpdir(), "aio-runs-")));
const dataDir = join(temporary, "data");
const root = join(temporary, "demo");
const RUN = "01MAG8RSKBQ2PXTQPXFXW5DX76";
const OTHER = "01MAG8SD6BQRRSRC8Y96ACSZXJ";

type FakeRun = { status: string; spans: any[]; output?: unknown; workflow?: string };
let runs: Map<string, FakeRun>;
let events: { name: string; data: any }[];
let url = "";

const span = (name: string, stepOp: string, status: string, output?: unknown) => ({ name, stepOp, stepId: `${stepOp}:${name}`, status, output });
const waiting = (...gates: [string, "approval" | "question"][]): FakeRun => ({
  status: "RUNNING",
  spans: gates.flatMap(([id, kind]) => [
    span(`aio-pending:${id}`, "RUN", "COMPLETED", { kind, stepId: id, message: `About ${id}?` }),
    span(id, "WAIT_FOR_EVENT", "WAITING"),
  ]),
});

const server = createServer(async (request, response) => {
  const { pathname } = new URL(request.url!, "http://x");
  let body = "";
  for await (const chunk of request) body += chunk;
  const send = (status: number, value: unknown) => response.writeHead(status).end(JSON.stringify(value));
  const raw = (id: string, run: FakeRun) => ({ id, status: run.status, function: { name: run.workflow ?? "demo/appr" }, startedAt: "2026-01-01T10:00:00Z" });
  if (pathname.startsWith("/e/")) {
    const event = JSON.parse(body);
    events.push(event);
    if (event.name.startsWith("aio/run.")) runs.set(RUN, waiting(["gate", "approval"]));
    else {
      // The waiting run receives the reply and finishes.
      const run = runs.get(event.data.runId)!;
      for (const s of run.spans) if (s.name === event.data.stepId) Object.assign(s, { status: "COMPLETED", output: { data: event.data } });
      if (run.spans.every((s) => s.status === "COMPLETED")) Object.assign(run, { status: "COMPLETED", output: { ok: true } });
    }
    return send(200, { ids: ["event1"], status: 200 });
  }
  let match;
  if (pathname === "/v1/events/event1/runs") return send(200, { data: [{ run_id: RUN }] });
  if (pathname === "/v2/runs") return send(200, { data: [...runs].map(([id, run]) => raw(id, run)) });
  if ((match = /^\/v2\/runs\/(\w+)(\/trace)?$/.exec(pathname))) {
    const run = runs.get(match[1]!);
    if (!run) return send(404, { errors: [] });
    return send(200, { data: match[2] ? { rootSpan: { name: "Run", children: run.spans } } : raw(match[1]!, run) });
  }
  if ((match = /^\/v1\/runs\/(\w+)$/.exec(pathname))) {
    const run = runs.get(match[1]!)!;
    if (request.method === "DELETE") run.status = "CANCELLED";
    return send(200, { data: { output: run.output } });
  }
  send(404, {});
});

async function aio(argv: string[], options: Partial<CliContext> = {}) {
  const lines: string[] = [];
  const code = await runV3(argv, { cwd: root, dataDir, env: { ...process.env, USER: "ada" }, write: (line) => lines.push(line), waitMs: 1000, pollMs: 20, ...options });
  return { code, output: lines.join("\n") };
}

function daemonUp(): void {
  writeState(dataDir, {
    daemon: processRef(process.pid),
    status: "running",
    startedAt: new Date().toISOString(),
    stopTimeoutMs: 1000,
    url,
    workers: [],
    worker: { status: "ready", generation: 1, errors: [], workflows: [{ id: "demo/appr", project: "demo", file: join(root, ".aio/workflows/appr.ts"), event: "aio/run.demo.appr" }] },
  });
}

before(async () => {
  mkdirSync(join(root, ".aio", "workflows"), { recursive: true });
  writeFileSync(
    join(root, ".aio", "workflows", "appr.ts"),
    `console.log("loaded");
export default (aio: any) => aio.workflow("appr", { input: (d: any) => { if (!d.name) throw new Error("name is required"); return d; } }, () => 1);\n`,
  );
  registerProject(root, dataDir);
  ensureKeys(dataDir);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(() => {
  runs = new Map();
  events = [];
  daemonUp();
});

after(() => {
  server.close();
  server.closeAllConnections();
  rmSync(temporary, { recursive: true, force: true });
});

test("every command needing the engine says how to start the daemon", async () => {
  rmSync(stateFile(dataDir));
  for (const argv of [["run", "appr"], ["status"], ["watch"], ["cancel", RUN], ["approve", RUN], ["reject", RUN], ["answer", RUN, "x"], ["open"], ["logs", RUN, "-f"]]) {
    await assert.rejects(aio(argv), /daemon is not running\. Start it with: aio daemon start/, argv.join(" "));
  }
  const ls = await aio(["ls"]);
  assert.match(ls.output, /demo\s+.*\n\s+file appr\.ts/);
  assert.match(ls.output, /Unavailable: the aio daemon is not running/);
});

test("an engine that does not answer is named", async () => {
  const dead = url;
  url = "http://127.0.0.1:1";
  daemonUp();
  url = dead;
  await assert.rejects(aio(["status"]), /Cannot reach the aio engine at http:\/\/127\.0\.0\.1:1 /);
});

test("every new command has its help", async () => {
  for (const command of ["run", "ls", "status", "logs", "watch", "cancel", "approve", "reject", "answer", "open"]) {
    const { code, output } = await aio([command, "--help"]);
    assert.equal(code, 0);
    assert.match(output, new RegExp(`^Usage: aio ${command}`));
  }
});

test("run checks the input, sends the event and prints the run ID", async () => {
  await assert.rejects(aio(["run", "appr"]), /Invalid workflow input: name is required/);
  await assert.rejects(aio(["run", "appr", "nope"]), /not valid JSON/);
  await assert.rejects(aio(["run", "appr", "[1]"]), /must be a JSON object/);
  await assert.rejects(aio(["run", "missing", "{}"]), /no workflow "demo\/missing"\. Loaded for this project: demo\/appr/);
  await assert.rejects(aio(["run", "appr"], { cwd: temporary }), /Not inside a project/);
  assert.deepEqual(events, []);
  assert.deepEqual(await aio(["run", "appr", '{"name":"x"}']), { code: 0, output: RUN });
  writeFileSync(join(temporary, "input.json"), '{"name":"y"}');
  await aio(["run", "demo/appr", "--input", join(temporary, "input.json")], { cwd: temporary });
  assert.deepEqual(events, [
    { name: "aio/run.demo.appr", data: { name: "x" } },
    { name: "aio/run.demo.appr", data: { name: "y" } },
  ]);
});

test("status shows steps, pending requests and the result", async () => {
  runs.set(RUN, { status: "RUNNING", spans: [span("build", "RUN", "COMPLETED"), ...waiting(["gate", "approval"]).spans] });
  const pending = await aio(["status"]);
  assert.match(pending.output, new RegExp(`Run ${RUN}  demo/appr\nStatus: waiting`));
  assert.match(pending.output, /completed\s+build/);
  assert.match(pending.output, /waiting\s+gate/);
  assert.match(pending.output, /approval "gate": About gate\?\n\s+aio approve \w+ gate/);
  assert.doesNotMatch(pending.output, /aio-pending/);

  runs.set(RUN, { status: "FAILED", spans: [], output: { name: "Error", message: "boom" } });
  assert.match((await aio(["status", RUN])).output, /Status: failed[\s\S]*Error: boom/);
  await assert.rejects(aio(["status", OTHER]), /Run not found/);
  await assert.rejects(aio(["status", "../x"]), /Run not found/);
});

test("ls lists workflows and recent runs", async () => {
  runs.set(RUN, waiting(["gate", "approval"]));
  runs.set(OTHER, { status: "COMPLETED", spans: [] });
  const { output } = await aio(["ls"]);
  assert.match(output, /demo\/appr  \(appr\.ts\)/);
  assert.match(output, new RegExp(`${RUN}\\s+demo/appr\\s+waiting`));
  assert.match(output, new RegExp(`${OTHER}\\s+demo/appr\\s+completed`));
});

test("approve and reject resolve the only pending step and send the decision", async () => {
  runs.set(RUN, waiting(["gate", "approval"]));
  assert.equal((await aio(["approve", RUN, "-m", "go ahead"])).output, `Approved "gate" of run ${RUN}.`);
  assert.equal(events[0]!.name, "aio/approval");
  const { by, ...data } = events[0]!.data;
  assert.ok(by);
  assert.deepEqual(data, { runId: RUN, stepId: "gate", decision: "approve", comment: "go ahead" });
  await assert.rejects(aio(["approve", RUN]), /\(completed\) has no pending approval/);

  runs.set(RUN, waiting(["a", "approval"], ["b", "approval"]));
  await assert.rejects(aio(["reject", RUN]), /several pending approvals: give the step[\s\S]*approval "a"[\s\S]*approval "b"/);
  await assert.rejects(aio(["reject", RUN, "c"]), /no pending approval "c"/);
  assert.match((await aio(["reject", RUN, "b"])).output, /Rejected "b"/);
  assert.equal(events.at(-1)!.data.decision, "reject");
});

test("answer takes an optional step before the text", async () => {
  runs.set(RUN, waiting(["gate", "approval"], ["which", "question"]));
  await assert.rejects(aio(["answer", RUN, "gate", "x"]), /no pending question "gate"/);
  await assert.rejects(aio(["answer", RUN, "a", "b", "c"]), /Quote an answer/);
  await aio(["answer", RUN, "the blue one"]);
  runs.set(RUN, waiting(["which", "question"]));
  await aio(["answer", RUN, "which", "red"]);
  assert.deepEqual(events.map((e) => [e.name, e.data.stepId, e.data.answer]), [
    ["aio/answer", "which", "the blue one"],
    ["aio/answer", "which", "red"],
  ]);
});

test("cancel stops a live run only", async () => {
  runs.set(RUN, waiting(["gate", "approval"]));
  assert.equal((await aio(["cancel", RUN])).output, `Cancelled run ${RUN}.`);
  await assert.rejects(aio(["cancel", RUN]), /already ended \(cancelled\)/);
  await assert.rejects(aio(["cancel", OTHER]), /Run not found/);
});

test("open prints the UI address and opens it", async () => {
  runs.set(RUN, waiting());
  const opened: string[] = [];
  const openUrl = (address: string) => void opened.push(address);
  assert.equal((await aio(["open"], { openUrl })).output, `${url}/runs`);
  assert.equal((await aio(["open", RUN], { openUrl })).output, `${url}/run?runID=${RUN}`);
  assert.deepEqual(opened, [`${url}/runs`, `${url}/run?runID=${RUN}`]);
  await assert.rejects(aio(["open", OTHER], { openUrl }), /Run not found/);
});

async function writeLog(runId: string, text: string): Promise<void> {
  const harness = withEventLog(createFakeHarness({ events: [{ type: "assistant_message", text }] }), { dataDir, runId, stepId: "work", attempt: 1 });
  await harness.run({ prompt: "Do it", cwd: root, model: "fake", permissionMode: "edit" });
}

test("logs prints a run's logs, and follows until the run ends", async () => {
  runs.set(RUN, waiting());
  assert.match((await aio(["logs", RUN])).output, /No agent log/);
  await assert.rejects(aio(["logs", OTHER]), /Run not found/);
  await writeLog(RUN, "hello \x1b[2Jworld");
  const printed = (await aio(["logs", RUN])).output;
  assert.match(printed, /== work \(attempt 1\)\n.* start fake fake \(edit\): Do it\n.* agent hello world\n.* end success/);
  assert.match((await aio(["logs", RUN, "other"])).output, /No agent log for run \w+, step other/);

  setTimeout(() => (runs.get(RUN)!.status = "COMPLETED"), 100);
  const followed = await aio(["logs", RUN, "--follow"]);
  assert.match(followed.output, /agent hello world/);
});

test("watch prints changes without a terminal and stops with the run", async () => {
  runs.set(RUN, waiting(["gate", "approval"]));
  setTimeout(() => Object.assign(runs.get(RUN)!, { status: "COMPLETED", output: "done" }), 150);
  const stdout = { isTTY: false, write: () => true, on: () => {}, off: () => {} };
  const { code, output } = await aio(["watch", RUN], { stdout });
  assert.equal(code, 0);
  assert.equal(output.match(/status: waiting/g)!.length, 1);
  assert.match(output, /status: completed/);
  assert.match(output, /Output:\n  done/);
});

test("watch in a terminal leaves on q and restores it, without touching the run", async () => {
  runs.set(RUN, waiting(["gate", "approval"]));
  let screen = "";
  let raw: boolean | undefined;
  let key: (data: string) => void = () => {};
  const stdout = { isTTY: true, columns: 60, rows: 20, write: (text: string) => (screen += text), on: () => {}, off: () => {} };
  const stdin = { isTTY: true, setRawMode: (value: boolean) => (raw = value), on: (_: "data", listener: any) => (key = listener), off: () => {}, resume: () => {}, pause: () => {} };
  setTimeout(() => key("q"), 100);
  const { code } = await aio(["watch", RUN], { stdout, stdin });
  assert.equal(code, 0);
  assert.equal(raw, false);
  assert.match(screen, /demo\/appr  waiting/);
  assert.ok(screen.endsWith("\x1b[?25h\x1b[?1049l"));
  assert.equal(runs.get(RUN)!.status, "RUNNING");
  assert.deepEqual(events, []);
});

test("a watch frame fits the terminal and keeps the latest steps and records", () => {
  const view = {
    run: { id: RUN, workflow: "demo/appr", status: "running" as const },
    steps: Array.from({ length: 30 }, (_, i) => ({ name: `step-${i}`, status: "completed", attempts: 1 })),
    pending: [{ kind: "approval" as const, stepId: "gate", message: "Ship?", ready: true }],
  };
  const records = Array.from({ length: 30 }, (_, i) => ({ ts: "2026-01-01T10:00:00Z", type: "assistant_message" as const, text: `message ${i} ${"x".repeat(100)}` }));
  for (const [columns, rows] of [[40, 18], [120, 40]] as const) {
    const frame = renderFrame(view, { stepName: "work", attempt: 1, records }, { columns, rows });
    assert.ok(frame.length <= rows, `${frame.length} lines`);
    assert.ok(frame.every((line) => line.length <= columns));
    const text = frame.join("\n");
    assert.match(text, /earlier step/);
    assert.match(text, /step-29/);
    assert.match(text, /message 29/);
    assert.match(text, /approval "gate"/);
  }
});

test("run logs are pruned at start and on the schedule", async () => {
  const directory = join(temporary, "retention");
  await withEventLog(createFakeHarness({ text: "ok" }), { dataDir: directory, runId: "old", stepId: "s", attempt: 1 })
    .run({ prompt: "p", cwd: root, model: "fake", permissionMode: "edit" });
  const messages: string[] = [];
  await new Promise((done) => setTimeout(done, 20));
  const stop = scheduleLogPruning(directory, 0, (message) => messages.push(message), 10);
  await new Promise((done) => setTimeout(done, 100));
  stop();
  assert.match(messages.join(), /removed the logs of 1 run/);
  assert.equal(retentionFromEnv({}), 14);
  assert.throws(() => retentionFromEnv({ AIO_LOG_RETENTION_DAYS: "x" }), /AIO_LOG_RETENTION_DAYS/);
});
