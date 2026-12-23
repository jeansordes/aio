import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Inngest } from "inngest";
import { createAioContext, definitionOf } from "./define.mts";
import { INTERRUPTED_NOTICE, beginAttempt } from "./interrupted.mts";
import { parseDuration } from "./limits.mts";

// Test double of the engine: each execution replays the handler from the top with the memoized
// results and runs at most one new step, as Inngest does without checkpointing.
function fakeInngest(): Inngest.Any {
  return { createFunction: (options: any, handler: any) => ({ options, handler }) } as unknown as Inngest.Any;
}

const contextFor = (dataDir: string) =>
  createAioContext({ inngest: fakeInngest(), project: "demo", root: "/demo", dataDir });

class Interrupt {}

async function execute(fn: unknown, data: unknown = {}, retries = 4) {
  const { handler } = fn as { handler: (context: any) => Promise<unknown> };
  const memo = new Map<string, { value?: string; error?: Error }>();
  const executed: string[] = [];
  let attempt = 0;
  for (;;) {
    const seen = new Map<string, number>();
    const step = {
      async run(id: string, action: () => unknown) {
        const n = seen.get(id) ?? 0;
        seen.set(id, n + 1);
        const key = `${id}#${n}`;
        const known = memo.get(key);
        if (known?.error) throw known.error;
        if (known) return known.value === undefined ? undefined : JSON.parse(known.value);
        executed.push(key);
        try {
          memo.set(key, { value: JSON.stringify(await action()) });
          attempt = 0;
        } catch (error) {
          const final = (error as Error).name === "NonRetriableError" || (error as Error).message.startsWith("aio run limit:");
          if (final || attempt >= retries) {
            memo.set(key, { error: new Error((error as Error).message) });
            attempt = 0;
          } else attempt += 1;
        }
        throw new Interrupt();
      },
    };
    try {
      const result = await handler({ event: { name: "e", data }, step, runId: "run-1", attempt, logger: console });
      return { result, executed };
    } catch (error) {
      if (!(error instanceof Interrupt)) throw Object.assign(error as Error, { executed });
    }
  }
}

const data = mkdtempSync(join(tmpdir(), "aio-workflow-"));
after(() => rmSync(data, { recursive: true, force: true }));
const aio = contextFor(data);
const agent = { prompt: "Do it", model: "m", permissionMode: "edit" } as const;

test("prefixes IDs with the project and derives the trigger event", () => {
  const fn = aio.workflow("hello", { description: "Hi" }, () => 1) as any;
  assert.equal(fn.options.id, "demo/hello");
  assert.deepEqual(fn.options.triggers, [{ event: "aio/run.demo.hello" }]);
  assert.equal(fn.options.description, "Hi");
  assert.equal(fn.options.timeouts, undefined);
  assert.equal(definitionOf(fn)?.event, "aio/run.demo.hello");
  assert.throws(() => aio.workflow("a b", {}, () => 1), /Invalid workflow ID/);
  assert.throws(() => aio.workflow("x", { timeout: "soon" }, () => 1), /Invalid duration/);
});

test("validates the input before the handler and for callers", async () => {
  let calls = 0;
  const input = (value: any) => {
    if (typeof value.task !== "string") throw new Error("task is required");
    return { task: value.task.trim() };
  };
  const fn = aio.workflow("in", { input }, (context) => ((calls += 1), context.input.task));
  assert.equal((await execute(fn, { task: " x " })).result, "x");
  await assert.rejects(execute(fn, {}), { name: "NonRetriableError", message: /Invalid workflow input: task is required/ });
  assert.equal(calls, 1);
  assert.throws(() => definitionOf(fn)!.validate({}), /task is required/);
  const schema = aio.workflow("zod-like", { input: { parse: (v: any) => v.n as number } }, (context) => context.input);
  assert.equal((await execute(schema, { n: 2 })).result, 2);
});

test("counts invocations across replays and fails at the maximum", async () => {
  const harness = aio.createFakeHarness({ text: "ok" });
  const loop = (times: number, max?: number) =>
    aio.workflow("loop", { ...(max !== undefined && { maxInvocations: max }) }, async ({ agentStep, invoke, step }) => {
      await step.run("free", () => 0);
      for (let i = 0; i < times; i++) await agentStep("agent", harness, agent);
      return invoke("script", () => "done");
    });
  assert.equal((await execute(loop(2, 3))).result, "done");
  await assert.rejects(execute(loop(3, 3)), { name: "NonRetriableError", message: /maximum of 3 agent or script invocations/ });
  harness.runs.length = 0;
  await assert.rejects(execute(loop(100)), /maximum of 100/);
  assert.equal(harness.runs.length, 100);
});

test("retries count toward the maximum", async () => {
  let tries = 0;
  const fn = aio.workflow("retry", { maxInvocations: 2 }, ({ invoke }) =>
    invoke("flaky", () => {
      tries += 1;
      throw new Error("boom");
    }),
  );
  await assert.rejects(execute(fn), /maximum of 2/);
  assert.equal(tries, 2);
});

test("stops a run past its timeout with an explicit reason", async () => {
  const hanging = aio.createFakeHarness({ hang: true });
  const fn = aio.workflow("slow", { timeout: "1s" }, ({ agentStep }) => agentStep("agent", hanging, agent)) as any;
  assert.equal(fn.options.timeouts.finish, "61s");
  await assert.rejects(execute(fn), { name: "NonRetriableError", message: /exceeded its timeout of 1s/ });
  assert.equal(parseDuration("1d12h"), 129_600_000);
});

test("tells a retried agent step to inspect the project", async () => {
  // Its own data directory: earlier tests left the marker of a timed out step under the same run.
  const aio = contextFor(join(data, "notice"));
  const harness = aio.createFakeHarness((_, run) => (run === 0 ? { error: new Error("crash") } : { text: "ok" }));
  const fn = aio.workflow("notice", {}, async ({ agentStep }) => {
    await agentStep("agent", harness, agent);
    await agentStep("agent", harness, agent);
  });
  await execute(fn);
  const [first, retry, next] = harness.runs;
  assert.equal(first!.prompt, "Do it");
  assert.equal(first!.cwd, "/demo");
  assert.deepEqual(first!.attempt, { number: 1 });
  assert.equal(retry!.prompt, `${INTERRUPTED_NOTICE}\n\nDo it`);
  assert.equal(retry!.attempt?.number, 2);
  assert.ok(retry!.attempt?.interrupted);
  assert.equal(next!.prompt, "Do it");
});

test("notices a session that never finished, even on attempt 0", () => {
  const options = { markers: join(data, "m"), runId: "r", stepId: "s", attempt: 0, prompt: "p", harness: "fake", model: "m" };
  beginAttempt(options); // the process dies here
  const resumed = beginAttempt(options);
  assert.equal(resumed.context.number, 2);
  assert.deepEqual(resumed.context.interrupted, { reason: "the previous attempt did not finish", harness: "fake", model: "m" });
  resumed.done();
  assert.equal(beginAttempt(options).prompt, "p");
});
