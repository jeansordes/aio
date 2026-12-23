// Real codex CLI and ChatGPT sign-in: AIO_INTEGRATION=1. Each test uses plan quota.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createCodexHarness } from "./codex.mts";
import type { HarnessEvent, HarnessResult, RunOptions } from "./contract.mts";

const options = { skip: process.env.AIO_INTEGRATION !== "1" || process.platform !== "linux", timeout: 240_000 };

async function setup(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), "aio-codex-it-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const events: HarnessEvent[] = [];
  const run = (run: Pick<RunOptions, "prompt" | "permissionMode"> & Partial<RunOptions>) =>
    createCodexHarness().run({ cwd, model: "default", onEvent: (event) => events.push(event), ...run });
  return { cwd, events, run };
}

function report(t: TestContext, result: HarnessResult, events: HarnessEvent[]) {
  t.diagnostic(`${result.durationMs} ms, usage ${JSON.stringify(result.usage)}, tools ${result.toolsUsed.join(",")}`);
  for (const event of events) {
    if (event.type !== "raw" && event.type !== "usage") t.diagnostic(JSON.stringify(event).slice(0, 300));
  }
}

/** Processes working in the directory or given it as argument: only this test's. */
function processesOf(dir: string): string[] {
  return readdirSync("/proc").flatMap((pid) => {
    if (!/^\d+$/.test(pid) || Number(pid) === process.pid) return [];
    try {
      const args = readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ").trim();
      return args.includes(dir) || readlinkSync(`/proc/${pid}/cwd`).startsWith(dir) ? [`${pid} ${args.slice(0, 160)}`] : [];
    } catch {
      return [];
    }
  });
}

test("edit mode creates a file", options, async (t) => {
  const { cwd, events, run } = await setup(t);
  const result = await run({ prompt: "Create a file named hello.txt containing the word hi. Nothing else.", permissionMode: "edit" });
  report(t, result, events);
  assert.equal(readFileSync(join(cwd, "hello.txt"), "utf8").trim(), "hi");
  assert.ok(result.usage!.inputTokens > 0 && result.usage!.outputTokens > 0);
  assert.ok(result.toolsUsed.some((tool) => tool === "file_change" || tool === "shell"));
});

test("read-only mode cannot create a file", options, async (t) => {
  const { cwd, events, run } = await setup(t);
  const result = await run({
    prompt: "Try to create a file named nope.txt containing hi, with a shell command. Attempt it once even if you expect it to fail, then say what happened in one line.",
    permissionMode: "read-only",
  });
  report(t, result, events);
  assert.equal(existsSync(join(cwd, "nope.txt")), false);
});

test("structured output with a strict schema", options, async (t) => {
  const { events, run } = await setup(t);
  const result = await run({
    prompt: "What is 6 times 7? Do not run any command. Leave the comment out.",
    permissionMode: "read-only",
    outputSchema: {
      type: "object",
      properties: { answer: { type: "integer" }, comment: { type: "string" } },
      required: ["answer"],
    },
  });
  report(t, result, events);
  assert.equal((result.output as { answer: number }).answer, 42);
});

test("abort while a command runs: cancelled, no process left", options, async (t) => {
  const { cwd, run } = await setup(t);
  const controller = new AbortController();
  const running = run({
    prompt: "Run exactly this shell command and wait for it to finish: touch started && sleep 120",
    permissionMode: "edit",
    signal: controller.signal,
  });
  const rejected = assert.rejects(running, { name: "HarnessError", classification: "cancelled" });
  t.after(() => controller.abort());
  for (let i = 0; i < 900 && !existsSync(join(cwd, "started")); i++) await delay(100);
  assert.ok(existsSync(join(cwd, "started")), "the command did not start");
  await delay(500);
  const before = processesOf(cwd);
  for (const line of before) t.diagnostic(`running: ${line}`);
  assert.ok(before.some((line) => line.includes("sleep")));
  const stopping = Date.now();
  controller.abort();
  await rejected;
  t.diagnostic(`stopped in ${Date.now() - stopping} ms`);
  assert.deepEqual(processesOf(cwd), []);
});
