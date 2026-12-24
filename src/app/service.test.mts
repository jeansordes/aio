// The application core against fake ports: no daemon, no engine, no files.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { EngineClient, Run, RunView } from "../core/engine.mts";
import type { AioPorts, DaemonStatus } from "./ports.mts";
import { createAio } from "./service.mts";

function fakePorts(overrides: { daemon?: DaemonStatus; runs?: Run[]; views?: Record<string, Partial<RunView>> } = {}) {
  const signals: { name: string; data: Record<string, unknown> }[] = [];
  const started: unknown[] = [];
  const runs = overrides.runs ?? [];
  let webRunning = false;
  const engine = {
    url: "http://engine",
    uiUrl: (runId?: string) => (runId ? `http://engine/run/${runId}` : "http://engine/runs"),
    startRun: async (project: string, id: string, input: unknown) => (started.push({ project, id, input }), "RUN1"),
    listRuns: async (limit: number) => runs.slice(0, limit),
    getRun: async (id: string) => runs.find((r) => r.id === id),
    inspect: async (id: string): Promise<RunView> => {
      const run = runs.find((r) => r.id === id)!;
      return { run, steps: [], pending: [], ...overrides.views?.[id] };
    },
    cancel: async () => {},
    signal: async (name: string, data: Record<string, unknown>) => {
      signals.push({ name, data });
      for (const view of Object.values(overrides.views ?? {})) view.pending = [];
    },
  } satisfies EngineClient;
  const daemon: DaemonStatus = overrides.daemon ?? {
    state: "running",
    worker: { status: "ready", workflows: [{ id: "demo/goal", project: "demo", file: "/p/demo/.aio/workflows/goal.ts" }], errors: [] },
  };
  const ports: AioPorts = {
    daemon: () => daemon,
    startDaemon: async () => {},
    engine: () => {
      if (daemon.state !== "running") throw new Error("The aio daemon is not running.");
      return engine;
    },
    projects: () => [{ name: "demo", root: "/p/demo" }],
    projectRootOf: (cwd) => (cwd.startsWith("/p/demo") ? "/p/demo" : undefined),
    workflowFiles: () => ["/p/demo/.aio/workflows/goal.ts"],
    logs: { list: async () => [], read: async () => [], follow: async function* () {} },
    validateInput: async ({ input }) => {
      if (!(input as { goal?: string }).goal) throw new Error("goal is required");
    },
    graphs: { ofRun: async () => undefined, current: () => undefined, read: () => ({ graphs: [], errors: [] }) },
    web: { url: () => "http://web", running: async () => webRunning, start: async () => void (webRunning = true) },
    user: () => "ada",
    sleep: async () => {},
  };
  return { ports, signals, started };
}

test("the overview works without the daemon and lists the workflow files", async () => {
  const { ports } = fakePorts({ daemon: { state: "stopped" } });
  const overview = await createAio(ports).overview();
  assert.equal(overview.daemon.state, "stopped");
  assert.deepEqual(overview.runs, []);
  assert.deepEqual(overview.projects[0]!.files, ["/p/demo/.aio/workflows/goal.ts"]);
});

test("the overview counts the pending requests of live runs only", async () => {
  const runs: Run[] = [
    { id: "A", workflow: "demo/goal", status: "running" },
    { id: "B", workflow: "demo/goal", status: "completed" },
  ];
  const pending = [{ kind: "approval" as const, stepId: "gate", message: "Ship?", ready: true }];
  const { ports } = fakePorts({ runs, views: { A: { pending }, B: { pending } } });
  const overview = await createAio(ports).overview();
  assert.deepEqual(overview.runs.map((r) => [r.id, r.pending]), [["A", 1], ["B", 0]]);
  assert.deepEqual(overview.projects[0]!.workflows.map((w) => [w.key, w.id]), [["demo/goal", "goal"]]);
});

test("start resolves the workflow from the project and checks the input before starting", async () => {
  const { ports, started } = fakePorts();
  const aio = createAio(ports, { waitMs: 0 });
  await assert.rejects(aio.start("goal", {}, { cwd: "/p/demo/src" }), /goal is required/);
  await assert.rejects(aio.start("goal", { goal: "x" }, { cwd: "/elsewhere" }), /Not inside a project/);
  await assert.rejects(aio.start("demo/nope", { goal: "x" }, { cwd: "/" }), /no workflow "demo\/nope"/);
  await assert.rejects(aio.start("demo/goal", [], { cwd: "/" }), /must be a JSON object/);
  assert.equal(await aio.start("demo/goal", { goal: "x" }, { cwd: "/" }), "RUN1");
  assert.deepEqual(started, [{ project: "demo", id: "goal", input: { goal: "x" } }]);
});

test("reply sends the decision to the only pending request and sees it received", async () => {
  const runs: Run[] = [{ id: "A", workflow: "demo/goal", status: "running" }];
  const { ports, signals } = fakePorts({ runs, views: { A: { pending: [{ kind: "approval", stepId: "gate", message: "Ship?", ready: true }] } } });
  const aio = createAio(ports, { waitMs: 50 });
  await assert.rejects(aio.reply("A", { kind: "question", answer: "x" }), /no pending question/);
  assert.deepEqual(await aio.reply("A", { kind: "approval", decision: "approve" }), { stepId: "gate", received: true });
  assert.deepEqual(signals, [{ name: "aio/approval", data: { runId: "A", stepId: "gate", decision: "approve", by: "ada" } }]);
});

test("the web view is started once, then only addressed", async () => {
  const { ports } = fakePorts({ runs: [{ id: "R1", workflow: "demo/goal", status: "running" }] });
  const aio = createAio(ports);
  assert.equal(await aio.webUrl(), undefined);
  assert.equal(await aio.openWeb("R1"), "http://web/runs/R1");
  assert.equal(await aio.webUrl(), "http://web");
});
