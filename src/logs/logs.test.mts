import assert from "node:assert/strict";
import { appendFile, lstat, lutimes, mkdir, mkdtemp, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { HarnessError, type HarnessEvent, type RunOptions } from "../harness/contract.mts";
import { createFakeHarness } from "../harness/fake.mts";
import {
  followRunLogs, listRunLogs, pruneRunLogs, readStepLog, runLogDir, safeName, stepLogPath,
  summarizeResult, SUMMARY_TEXT_LIMIT, withEventLog,
} from "./index.mts";

const events: HarnessEvent[] = [
  { type: "tool_call", name: "read", input: { path: "a" } },
  { type: "usage", usage: { inputTokens: 10, outputTokens: 2 } },
  { type: "assistant_message", text: "done" },
];
const options: RunOptions = { prompt: "do it", cwd: "/tmp", model: "m1", permissionMode: "read-only" };

async function temporary(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "aio-logs-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
const ref = { runId: "run1", stepId: "implement", attempt: 1 };
const mode = async (path: string) => (await lstat(path)).mode & 0o777;

test("writes start, events and end owner-only, and forwards events", async (t) => {
  const dataDir = join(await temporary(t), "data");
  const seen: HarnessEvent[] = [];
  const harness = withEventLog(createFakeHarness({ events }), { dataDir, ...ref, workflow: "w" });
  const result = await harness.run({ ...options, onEvent: (event) => seen.push(event) });

  assert.equal(harness.id, "fake");
  assert.deepEqual(seen, events);
  const records: any[] = await readStepLog(dataDir, "run1", "implement");
  assert.deepEqual(records.map((r) => r.type), ["start", "tool_call", "usage", "assistant_message", "end"]);
  assert.ok(records.every((r) => !Number.isNaN(Date.parse(r.ts))));
  assert.equal(records[0].prompt, "do it");
  assert.equal(records[0].promptLength, 5);
  assert.equal(records[0].promptSha256.length, 64);
  assert.equal(records[0].permissionMode, "read-only");
  assert.equal(records[0].model, "m1");
  assert.equal(records[0].workflow, "w");
  assert.equal(records[4].outcome, "success");
  assert.equal(records[4].text, result.text);
  assert.equal(typeof records[4].durationMs, "number");

  assert.equal(await mode(join(dataDir, "runs")), 0o700);
  assert.equal(await mode(runLogDir(dataDir, "run1")), 0o700);
  assert.equal(await mode(join(dataDir, stepLogPath(ref))), 0o600);
});

test("records failures with their classification and rethrows", async (t) => {
  const dataDir = await temporary(t);
  const error = new HarnessError("quota", "no quota left", { resetAt: new Date("2027-01-01T00:00:00Z") });
  const harness = withEventLog(createFakeHarness({ events, error }), { dataDir, ...ref });
  await assert.rejects(harness.run(options), (thrown) => thrown === error);
  const end: any = (await readStepLog(dataDir, "run1", "implement", 1)).at(-1);
  assert.equal(end.outcome, "error");
  assert.deepEqual(end.error, {
    classification: "quota", message: "no quota left", diagnostic: "no quota left", resetAt: "2027-01-01T00:00:00.000Z",
  });
});

test("a logging failure does not break the run and is reported once", async (t) => {
  const dataDir = join(await temporary(t), "file");
  await writeFile(dataDir, "not a directory");
  const stderr = t.mock.method(process.stderr, "write", () => true);
  const harness = withEventLog(createFakeHarness({ events }), { dataDir, ...ref });
  assert.equal((await harness.run(options)).text, "done");
  await harness.run(options);
  assert.equal(stderr.mock.callCount(), 1);
});

test("refuses a symlinked run directory and skips unserializable events", async (t) => {
  const dataDir = await temporary(t);
  const outside = await temporary(t);
  const stderr = t.mock.method(process.stderr, "write", () => true);
  await mkdir(join(dataDir, "runs"));
  await symlink(outside, runLogDir(dataDir, "run1"));
  await withEventLog(createFakeHarness({ events }), { dataDir, ...ref }).run(options);
  assert.deepEqual(await readdir(outside), []);

  const bad = createFakeHarness({ events: [{ type: "raw", source: "x", data: 1n }, ...events] });
  await withEventLog(bad, { dataDir, ...ref, runId: "run2" }).run(options);
  assert.equal((await readStepLog(dataDir, "run2", "implement")).length, 5);
  assert.equal(stderr.mock.callCount(), 2);
});

test("ids are sanitized without collisions", async (t) => {
  assert.equal(safeName("01J9ZK-step_1.a"), "01J9ZK-step_1.a");
  assert.notEqual(safeName("a/b"), safeName("a:b"));
  for (const id of ["..", ".", "", "../../etc", "x".repeat(500)]) {
    assert.match(safeName(id), /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,100}$/);
  }
  const dataDir = await temporary(t);
  await withEventLog(createFakeHarness(), { dataDir, runId: "../up", stepId: "a/b", attempt: 2 }).run(options);
  assert.equal((await readStepLog(dataDir, "../up", "a/b")).length, 2);
  assert.deepEqual(await readdir(dataDir), ["runs"]);
});

test("summary is compact, truncated and serializable", async () => {
  const text = `${"a".repeat(SUMMARY_TEXT_LIMIT - 1)}\u{1F600}${"b".repeat(100_000)}`;
  const result = await createFakeHarness({ events, text }).run(options);
  const summary = summarizeResult(result, ref);
  assert.equal(summary.text, "a".repeat(SUMMARY_TEXT_LIMIT - 1));
  assert.equal(summary.textTruncated, true);
  assert.deepEqual(summary.toolsUsed, ["read"]);
  assert.deepEqual(summary.usage, { inputTokens: 10, outputTokens: 2 });
  assert.equal(summary.eventCounts.tool_call, 1);
  assert.equal(summary.logFile, "runs/run1/implement.1.jsonl");
  assert.deepEqual(JSON.parse(JSON.stringify(summary)), summary);
  assert.ok(JSON.stringify(summary).length < SUMMARY_TEXT_LIMIT + 1000);
});

test("follow yields appended lines and new files, then stops on abort", { timeout: 5000 }, async (t) => {
  const dataDir = await temporary(t);
  const controller = new AbortController();
  const follower = followRunLogs(dataDir, "run1", { signal: controller.signal, pollMs: 5 });
  const next = async () => (await follower.next()).value!;

  // The run directory does not exist yet.
  const first = next();
  await mkdir(runLogDir(dataDir, "run1"), { recursive: true });
  const path = join(dataDir, stepLogPath(ref));
  await writeFile(path, '{"ts":"1","type":"error","message":"one"}\n{"ts":"2","type":"error",');
  assert.equal((await first as any).record.message, "one");

  const second = next();
  await appendFile(path, '"message":"tw\u00e9"}\n');
  assert.equal((await second as any).record.message, "tw\u00e9");

  await writeFile(join(dataDir, stepLogPath({ ...ref, stepId: "review" })), '{"ts":"3","type":"error","message":"new"}\n');
  const third = await next();
  assert.equal(third.stepName, "review");
  assert.equal(third.attempt, 1);

  const last = follower.next();
  controller.abort();
  assert.equal((await last).done, true);
  assert.equal((await listRunLogs(dataDir, "run1")).length, 2);
  assert.deepEqual(await listRunLogs(dataDir, "unknown"), []);
});

test("prunes only old real run directories", async (t) => {
  const dataDir = await temporary(t);
  const outside = await temporary(t);
  await writeFile(join(outside, "keep"), "x");
  const old = new Date(Date.now() - 20 * 86_400_000);
  for (const runId of ["old", "recent", "appended"]) {
    await withEventLog(createFakeHarness(), { dataDir, ...ref, runId }).run(options);
  }
  // "appended" has an old directory but a recent file; "old" holds a symlink pointing outside.
  await symlink(outside, join(dataDir, "runs", "link"));
  await symlink(outside, join(runLogDir(dataDir, "old"), "inner"));
  await lutimes(join(runLogDir(dataDir, "old"), "inner"), old, old);
  await utimes(join(dataDir, stepLogPath({ ...ref, runId: "old" })), old, old);
  for (const runId of ["old", "appended"]) await utimes(runLogDir(dataDir, runId), old, old);
  assert.deepEqual(await pruneRunLogs(dataDir), ["old"]);
  assert.deepEqual((await readdir(join(dataDir, "runs"))).sort(), ["appended", "link", "recent"]);
  assert.deepEqual((await pruneRunLogs(dataDir, { maxAgeDays: 1, now: Date.now() + 2 * 86_400_000 })).sort(), ["appended", "recent"]);
  assert.deepEqual(await readdir(outside), ["keep"]);

  const linked = await temporary(t);
  await symlink(outside, join(linked, "runs"));
  assert.deepEqual(await pruneRunLogs(linked, { maxAgeDays: 0, now: Date.now() + 86_400_000 }), []);
  await assert.rejects(pruneRunLogs(dataDir, { maxAgeDays: -1 }), RangeError);
});
