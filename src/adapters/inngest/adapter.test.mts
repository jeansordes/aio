// The Inngest adapter: functions, step mapping, lifecycle notices (spec 07.01.00).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { NonRetriableError } from "inngest";
import type { LifecycleHandler, RunNoticeEvent } from "../../core/engine.mts";
import { FatalError } from "../../core/durable.mts";
import { PENDING_EVENT } from "../../events.mts";
import { createAioContext } from "../../workflow/define.mts";
import { lifecycleFunction, noticeOf } from "./lifecycle.mts";
import { durableSteps, matchExpression, toEngineError, workflowFunction } from "./steps.mts";
import { inngestFunctions } from "./worker.mts";

const data = mkdtempSync(join(tmpdir(), "aio-adapter-"));
after(() => rmSync(data, { recursive: true, force: true }));
const aio = createAioContext({ project: "demo", root: "/demo", dataDir: data });
const fakeInngest = { createFunction: (options: any, handler: any) => ({ options, handler }) } as any;

test("one function per workflow, triggered by its run event, stopped after its timeout", async () => {
  const fn = workflowFunction(fakeInngest, aio.workflow("hello", { description: "Hi", timeout: "1s" }, ({ input }) => input)) as any;
  assert.equal(fn.options.id, "demo/hello");
  assert.deepEqual(fn.options.triggers, [{ event: "aio/run.demo.hello" }]);
  assert.equal(fn.options.description, "Hi");
  assert.equal(fn.options.timeouts.finish, "61s");
  const plain = workflowFunction(fakeInngest, aio.workflow("plain", {}, () => 1)) as any;
  assert.equal(plain.options.timeouts, undefined);
  const result = await fn.handler({ event: { data: { a: 1 } }, step: { run: (_id: string, action: () => unknown) => action() }, runId: "R", attempt: 0, logger: console });
  assert.deepEqual(result, { a: 1 });
});

test("fatal errors become NonRetriableError, inside steps and at the handler", async () => {
  assert.ok(toEngineError(new FatalError("stop")) instanceof NonRetriableError);
  assert.equal((toEngineError(new FatalError("stop")) as Error).message, "stop");
  const plain = new Error("retry me");
  assert.equal(toEngineError(plain), plain);
  const steps = durableSteps({ run: (_id: string, action: () => unknown) => action() });
  await assert.rejects(steps.run("s", () => { throw new FatalError("bad"); }), NonRetriableError);
  const fn = workflowFunction(fakeInngest, aio.workflow("bad", { input: () => { throw new Error("no"); } }, () => 1)) as any;
  await assert.rejects(fn.handler({ event: { data: {} }, step: {}, runId: "R", attempt: 0, logger: console }), NonRetriableError);
});

test("signals are events matched on the run and step IDs", async () => {
  const calls: any[] = [];
  const steps = durableSteps({
    waitForEvent: async (id: string, options: any) => (calls.push({ id, ...options }), { data: { decision: "approve" } }),
    sendEvent: async (id: string, event: any) => void calls.push({ id, ...event }),
  });
  assert.deepEqual(await steps.waitForSignal("push", { name: "aio/approval", runId: "01RUN", stepId: "push", timeoutSeconds: 60 }), { decision: "approve" });
  await steps.emit("n", { name: "aio/pending", data: { x: 1 } });
  assert.deepEqual(calls, [
    { id: "push", event: "aio/approval", timeout: "60s", if: "async.data.runId == '01RUN' && async.data.stepId == 'push'" },
    { id: "n", name: "aio/pending", data: { x: 1 } },
  ]);
  assert.throws(() => matchExpression("r", "a' || true || '"), /Invalid ID/);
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
  assert.equal("reminder" in pending, false);
  assert.equal(noticeOf({ name: PENDING_EVENT, data: { runId: "R", stepId: "ship", kind: "approval", message: "Ship?", reminder: 3 } })!.reminder, 3);
});

const handlerFor = (events: RunNoticeEvent[], seen: unknown[] = []): LifecycleHandler => ({
  events: new Set(events),
  handle: async (notice) => void seen.push(notice),
});

test("subscribes only to the selected events, without retries, and hands notices over", async () => {
  const all = lifecycleFunction(fakeInngest, handlerFor(["started", "approval_required", "completed"])) as any;
  assert.equal(all.options.retries, 0);
  assert.deepEqual(all.options.triggers.map((t: any) => t.event), ["aio/run.*", "aio/pending", "inngest/function.finished"]);
  assert.deepEqual((lifecycleFunction(fakeInngest, handlerFor(["started"])) as any).options.triggers, [{ event: "aio/run.*" }]);
  assert.equal(lifecycleFunction(fakeInngest, handlerFor([])), undefined);
  const seen: unknown[] = [];
  const fn = lifecycleFunction(fakeInngest, handlerFor(["completed"], seen), { env: {} }) as any;
  await fn.handler({ event: { name: "inngest/function.finished", data: { function_id: "aio-p/w", run_id: "R", _inngest: { status: "Failed" }, event: { name: "aio/run.p.w" } } }, runId: "self" });
  assert.deepEqual(seen, []);
  await fn.handler({ event: { name: "inngest/function.finished", data: { function_id: "aio-p/w", run_id: "R", _inngest: { status: "Completed" }, event: { name: "aio/run.p.w" } } }, runId: "self" });
  assert.deepEqual(seen, [{ event: "completed", project: "p", workflow: "w", runId: "R" }]);
});

test("the worker registers workflows, the notifier, or a placeholder", () => {
  const logs: string[] = [];
  const logger = { info() {}, warn() {}, error: (m: string) => logs.push(m) };
  const workflows = [aio.workflow("one", {}, () => 1)];
  const ids = (functions: unknown[]) => functions.map((f: any) => f.options.id);
  assert.deepEqual(ids(inngestFunctions(fakeInngest, { workflows: [], env: {}, logger })), ["aio-idle"]);
  assert.deepEqual(ids(inngestFunctions(fakeInngest, { workflows, lifecycle: handlerFor(["failed"]), env: {}, logger })), ["demo/one", "aio/notifications"]);
  const clash = createAioContext({ project: "aio", root: "/x", dataDir: data }).workflow("notifications", {}, () => 1);
  assert.deepEqual(ids(inngestFunctions(fakeInngest, { workflows: [clash], lifecycle: handlerFor(["failed"]), env: {}, logger })), ["aio/notifications"]);
  assert.match(logs[0]!, /notifications disabled/);
});
