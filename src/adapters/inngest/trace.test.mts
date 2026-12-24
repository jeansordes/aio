import assert from "node:assert/strict";
import { test } from "node:test";
import type { Run } from "../../core/engine.mts";
import type { Span } from "./client.mts";
import { clean, formatDuration } from "../../ui/format.mts";
import { analyzeTrace } from "./trace.mts";

const run: Run = { id: "01MAG8RSKBQ2PXTQPXFXW5DX76", workflow: "demo/appr", status: "running" };
const step = (name: string, extra: Partial<Span> = {}): Span => ({ name, stepOp: "RUN", stepId: name, status: "COMPLETED", ...extra });
const record = (stepId: string, kind = "approval", message = "Ship it?") =>
  step(`aio-pending:${stepId}`, { output: { kind, stepId, message } });
const wait = (stepId: string, extra: Partial<Span> = {}): Span => ({ name: stepId, stepOp: "WAIT_FOR_EVENT", stepId: `w-${stepId}`, status: "WAITING", ...extra });
const root = (...children: Span[]): Span => ({ name: "Run", children });

test("a recorded request without a completed wait is pending", () => {
  const recorded = analyzeTrace(run, root(record("gate")));
  assert.deepEqual(recorded.pending, [{ kind: "approval", stepId: "gate", message: "Ship it?", ready: false }]);
  const waiting = analyzeTrace(run, root(step("aio-run-start"), record("gate"), wait("gate")));
  assert.equal(waiting.pending[0]!.ready, true);
  assert.deepEqual(waiting.steps.map((s) => [s.name, s.status]), [["gate", "waiting"]]);
});

test("a completed wait closes the request and says who decided", () => {
  const output = { data: { decision: "reject", by: "ada", comment: "not yet" } };
  const view = analyzeTrace(run, root(record("gate"), wait("gate", { status: "COMPLETED", output })));
  assert.deepEqual(view.pending, []);
  assert.equal(view.steps[0]!.detail, "rejected by ada: not yet");
  const timedOut = analyzeTrace(run, root(record("q", "question"), wait("q", { status: "COMPLETED", output: null })));
  assert.equal(timedOut.steps[0]!.detail, "timed out");
});

test("a step ID asked twice is pending again", () => {
  const view = analyzeTrace(run, root(
    record("gate"), wait("gate", { status: "COMPLETED" }),
    { ...record("gate", "approval", "Again?"), stepId: "second" },
  ));
  assert.deepEqual(view.pending.map((p) => p.message), ["Again?"]);
});

test("retries make one step; engine spans are hidden; running steps have no name", () => {
  const failed = step("bad", { status: "FAILED", output: { message: "nope" } });
  const view = analyzeTrace(run, root(
    { ...failed, children: [{ name: "Attempt 0" }, { name: "Attempt 1" }] },
    failed,
    { name: "executor.nonstep", status: "FAILED" },
    { name: "Finalization", status: "FAILED" },
    { name: "Execution", status: "RUNNING", children: [{ name: "Attempt 0" }] },
  ));
  assert.deepEqual(view.steps.map((s) => [s.name, s.status, s.attempts, s.detail]), [
    ["bad", "failed", 2, "nope"],
    [undefined, "running", 1, undefined],
  ]);
});

test("an ended run has nothing pending", () => {
  const view = analyzeTrace({ ...run, status: "cancelled" }, root(record("gate"), wait("gate")));
  assert.deepEqual(view.pending, []);
  assert.equal(view.steps[0]!.status, "cancelled");
});

test("untrusted text loses its escape sequences", () => {
  assert.equal(clean("\x1b]0;title\x07\x1b[31mred\x1b[0m\r\x07"), "red");
  assert.equal(formatDuration("2026-01-01T00:00:00Z", "2026-01-01T01:02:03Z"), "1h02m");
  assert.equal(formatDuration("2026-01-01T00:00:00Z", "2026-01-01T00:01:05Z"), "1m05s");
});

test("a reminder's wait goes on with its request", () => {
  const planned = (n: number) => step("aio-pending:gate", { output: { kind: "approval", stepId: "gate", message: "Ship it?", reminders: n } });
  const timedOut = { status: "COMPLETED", output: null } as const;
  const reminded = analyzeTrace(run, root(planned(2), wait("gate", timedOut), wait("gate:remind-1")));
  assert.deepEqual(reminded.pending.map((p) => [p.stepId, p.ready]), [["gate", true]]);
  assert.deepEqual(reminded.steps.map((s) => [s.name, s.status, s.detail]), [["gate", "completed", "no reply yet, reminded"], ["gate:remind-1", "waiting", undefined]]);
  // Between two waits, the request stays pending, not listened to.
  assert.deepEqual(analyzeTrace(run, root(planned(1), wait("gate", timedOut))).pending.map((p) => p.ready), [false]);
  // After the last wait, it timed out; a reply closes it at any wait.
  assert.deepEqual(analyzeTrace(run, root(planned(1), wait("gate", timedOut), wait("gate:remind-1", timedOut))).pending, []);
  const answered = analyzeTrace(run, root(
    planned(2), wait("gate", timedOut), wait("gate:remind-1", { status: "COMPLETED", output: { data: { decision: "approve", by: "ada" } } }),
  ));
  assert.deepEqual(answered.pending, []);
  assert.equal(answered.steps[1]!.detail, "approved by ada");
  // Without reminders, a timed-out wait closes the request as before.
  assert.deepEqual(analyzeTrace(run, root(record("gate"), wait("gate", timedOut))).pending, []);
});
