import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakeHarness, HarnessError, type HarnessEvent, type RunOptions } from "./index.mts";

const options: RunOptions = { prompt: "p", cwd: "/tmp", model: "m", permissionMode: "read-only" };
const classified = (classification: string) => (error: unknown) =>
  error instanceof HarnessError && error.classification === classification && error.harness === "fake";

test("streams scripted events and summarizes them", async () => {
  const usage = { inputTokens: 10, outputTokens: 3 };
  const events: HarnessEvent[] = [
    { type: "tool_call", name: "Read" },
    { type: "tool_call", name: "Read" },
    { type: "command_execution", command: "ls", status: "completed", exitCode: 0 },
    { type: "file_change", changes: [{ path: "a", kind: "add" }], status: "completed" },
    { type: "usage", usage },
    { type: "assistant_message", text: '{"ok":true}' },
  ];
  const harness = createFakeHarness({ events });
  const seen: HarnessEvent[] = [];
  const result = await harness.run({ ...options, outputSchema: { type: "object" }, onEvent: (e) => seen.push(e) });
  assert.deepEqual(seen, events);
  assert.equal(harness.runs.length, 1);
  const { durationMs, ...rest } = result;
  assert.ok(durationMs >= 0);
  assert.deepEqual(rest, {
    harness: "fake",
    model: "m",
    text: '{"ok":true}',
    output: { ok: true },
    toolsUsed: ["Read", "shell", "file_change"],
    usage,
    eventCounts: { tool_call: 2, command_execution: 1, file_change: 1, usage: 1, assistant_message: 1 },
  });
});

test("scripted errors are HarnessErrors and can vary per run", async () => {
  const harness = createFakeHarness((_, run) => (run === 0 ? { error: new Error("quota exhausted") } : { text: "ok" }));
  await assert.rejects(harness.run(options), classified("quota"));
  assert.equal((await harness.run(options)).text, "ok");
  await assert.rejects(
    createFakeHarness({ text: "no" }).run({ ...options, outputSchema: { type: "object" } }),
    classified("invalid_output"),
  );
});

test("abort cancels before, between and after events", async () => {
  await assert.rejects(createFakeHarness().run({ ...options, signal: AbortSignal.abort() }), classified("cancelled"));

  const hanging = new AbortController();
  const run = createFakeHarness({ hang: true }).run({ ...options, signal: hanging.signal });
  setTimeout(() => hanging.abort(), 10);
  await assert.rejects(run, classified("cancelled"));

  const controller = new AbortController();
  let count = 0;
  const message: HarnessEvent = { type: "assistant_message", text: "a" };
  await assert.rejects(
    createFakeHarness({ events: [message, message] }).run({
      ...options,
      signal: controller.signal,
      onEvent: () => { count++; controller.abort(); },
    }),
    classified("cancelled"),
  );
  assert.equal(count, 1);
});
