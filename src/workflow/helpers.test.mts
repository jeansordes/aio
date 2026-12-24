import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { isFatal, type RunnableWorkflow } from "../core/durable.mts";
import { ANSWER_EVENT, APPROVAL_EVENT } from "../events.mts";
import { HarnessError } from "../harness/contract.mts";
import { createProfileSource } from "./agents.mts";
import { createAioContext } from "./define.mts";
import { MAX_REMINDERS } from "./human.mts";
import { INTERRUPTED_NOTICE } from "./interrupted.mts";
import { runScript, SCRIPT_OUTPUT_LIMIT } from "./script.mts";
import { checkValidation } from "./validate.mts";

// Replays the handler from the top with memoized results, one new step per execution.
type Waits = (id: string, options: any) => unknown;
class Interrupt {}

type Runnable = Pick<RunnableWorkflow, "execute">;

async function execute(fn: Runnable, { wait = () => null, runId = "run-1" }: { wait?: Waits; runId?: string } = {}) {
  const memo = new Map<string, { value?: string; error?: Error }>();
  const steps: { op: string; id: string; value?: any }[] = [];
  /** Events emitted, once per step ID (replays emit again). */
  const emitted = new Map<string, any>();
  let attempt = 0;
  for (;;) {
    const seen = new Map<string, number>();
    const next = async (op: string, id: string, action: () => unknown) => {
      const n = seen.get(id) ?? 0;
      seen.set(id, n + 1);
      const key = `${id}#${n}`;
      const known = memo.get(key);
      if (known?.error) throw known.error;
      if (known) return known.value === undefined ? undefined : JSON.parse(known.value);
      try {
        const value = await action();
        memo.set(key, { value: JSON.stringify(value) });
        steps.push({ op, id, value });
        attempt = 0;
      } catch (error) {
        if (isFatal(error) || attempt >= 2) {
          memo.set(key, { error: Object.assign(new Error((error as Error).message), { name: (error as Error).name }) });
          attempt = 0;
        } else attempt += 1;
      }
      throw new Interrupt();
    };
    const step = {
      run: (id: string, action: () => unknown) => next("run", id, action),
      sleepUntil: (id: string, until: string) => next("sleep", id, () => until),
      waitForSignal: (id: string, options: any) => next("wait", id, () => wait(id, options)),
      emit: async (id: string, event: unknown) => void emitted.set(id, event),
    };
    try {
      const result: any = await fn.execute({ input: {}, steps: step as any, runId, attempt, logger: console });
      return { result, steps, emitted };
    } catch (error) {
      if (!(error instanceof Interrupt)) throw Object.assign(error as Error, { steps, emitted });
    }
  }
}

const temporary = mkdtempSync(join(tmpdir(), "aio-helpers-"));
after(() => rmSync(temporary, { recursive: true, force: true }));
const dataDir = join(temporary, "data");
const root = join(temporary, "project");
mkdirSync(root);
mkdirSync(join(temporary, "config", "aio"), { recursive: true });
writeFileSync(
  join(temporary, "config", "aio", "model-profiles.yaml"),
  `profiles:
  mid:
    - { harness: first, model: a }
    - { harness: second, model: b }
  low:
    - { harness: second, model: c }
  single:
    - { harness: first, model: a }
  other:
    - { harness: cursor, model: x }
    - { harness: second, model: b }
`,
);
const env = { ...process.env, XDG_CONFIG_HOME: join(temporary, "config"), INNGEST_SIGNING_KEY: "secret" };
const warnings: string[] = [];
const context = () =>
  createAioContext({
    project: "demo", root, dataDir, env,
    profiles: createProfileSource(env, (message) => warnings.push(message)),
  });

const logged = (file: string) =>
  readFileSync(join(dataDir, file), "utf8").trim().split("\n").map((line) => JSON.parse(line));
const quota = (resetAt?: Date) => new HarnessError("quota", "usage limit reached", resetAt ? { resetAt } : {});

test("agent falls back along the profile, logs the session and keeps exclusions for the run", async () => {
  const aio = context();
  const first = aio.createFakeHarness({ error: quota() }, "first");
  const second = aio.createFakeHarness({ text: "done" }, "second");
  aio.registerHarness("first", first);
  aio.registerHarness("second", second);
  const fn = aio.workflow("fallback", {}, async ({ agent }) => [
    await agent("work", undefined, "Do it"),
    await agent("work", "mid", "Again"),
  ]);
  const { result } = await execute(fn, { runId: "run-fallback" });
  const [one, two] = result;
  assert.equal(one.harness, "second");
  assert.equal(one.text, "done");
  assert.deepEqual(one.attempts.map((a: any) => a.outcome), ["failed", "success"]);
  assert.deepEqual(two.attempts.map((a: any) => a.outcome), ["excluded", "success"]);
  assert.equal(first.runs.length, 1);
  assert.equal(second.runs[0]!.permissionMode, "edit");
  assert.equal(second.runs[0]!.cwd, root);
  assert.equal(second.runs[0]!.prompt, `${INTERRUPTED_NOTICE}\n\nDo it`);
  assert.equal(one.logFile, "runs/run-fallback/work.1.jsonl");
  assert.notEqual(two.logFile, one.logFile);
  const records = logged(one.logFile);
  assert.equal(records[0].type, "start");
  assert.equal(records[0].workflow, "fallback");
  assert.equal(records.at(-1).outcome, "success");
  assert.ok(records.some((r) => r.type === "raw" && r.source === "aio" && r.data.profileAttempts.length === 2));
});

test("agent sleeps until the reset and retries under a new step ID", async () => {
  const aio = context();
  // Short enough that the fake sleep can really let it pass.
  const reset = new Date(Date.now() + 200);
  const first = aio.createFakeHarness((_, run) => (run === 0 ? { error: quota(reset) } : { text: "back" }), "first");
  aio.registerHarness("first", first);
  const workflow = aio.workflow("wait", {}, ({ agent }) => agent("work", "single", "Do it"));
  const slept: string[] = [];
  const fn: Runnable = {
    execute: (execution) =>
      workflow.execute({
        ...execution,
        steps: {
          ...execution.steps,
          sleepUntil: async (id, until) => {
            await execution.steps.sleepUntil(id, until);
            slept.push(String(until));
            await sleep(300);
          },
        },
      }),
  };
  const { result, steps } = await execute(fn, { runId: "run-wait" });
  assert.deepEqual(steps.map((s) => [s.op, s.id]), [["run", "work"], ["sleep", "work:wait-1"], ["run", "work:retry-1"]]);
  // At least a minute, so a reset time already passed cannot make a busy loop.
  assert.ok(Date.parse(slept[0]!) >= reset.getTime() + 50_000);
  assert.equal(result.text, "back");
  assert.match(result.logFile, /^runs\/run-wait\/work_retry-1-[0-9a-f]{8}\.1\.jsonl$/);
  assert.equal(first.runs[1]!.prompt, `${INTERRUPTED_NOTICE}\n\nDo it`);
});

test("agent gives up without a reset time, after maxWaits, and on a missing profile", async () => {
  const aio = context();
  const unknown = aio.createFakeHarness({ error: quota() }, "first");
  aio.registerHarness("first", unknown);
  await assert.rejects(
    execute(aio.workflow("a", {}, ({ agent }) => agent("w", "single", "p")), { runId: "a" }),
    { name: "FatalError", message: /No reset time is known/ },
  );
  aio.registerHarness("first", aio.createFakeHarness({ error: quota(new Date(Date.now() + 3_600_000)) }, "first"));
  await assert.rejects(
    execute(aio.workflow("b", {}, ({ agent }) => agent("w", "single", "p", { maxWaits: 1 })), { runId: "b" }),
    (error: any) => /still exhausted after 1 wait/.test(error.message) && error.steps.filter((s: any) => s.op === "sleep").length === 1,
  );
  await assert.rejects(
    execute(aio.workflow("c", { timeout: "1m" }, ({ agent }) => agent("w", "single", "p")), { runId: "c" }),
    /beyond the longest allowed wait/,
  );
  await assert.rejects(execute(aio.workflow("d", {}, ({ agent }) => agent("w", "nope", "p"))), /Missing model profile: nope/);
});

test("warns once about entries it cannot run", async () => {
  warnings.length = 0;
  const aio = context();
  aio.registerHarness("second", aio.createFakeHarness({ text: "ok" }, "second"));
  await execute(aio.workflow("w", {}, async ({ agent }) => [await agent("x", "other", "p"), await agent("y", "other", "p")]));
  assert.equal(warnings.filter((w) => /cursor/.test(w)).length, 1);
});

test("validate runs read-only, checks every criterion and retries malformed answers", async () => {
  const aio = context();
  const criteria = ["The file exists.", "Tests pass"];
  const entry = (criterion: string, status = "satisfied") => ({ criterion, status, evidence: "seen in a.js" });
  const good = { criteria: [entry("1. The file exists"), entry("Tests pass", "indeterminate")] };
  const validator = aio.createFakeHarness(
    (_, run) => ({ output: run === 0 ? { criteria: [entry(criteria[0]!)] } : good, text: "{}" }),
    "second",
  );
  aio.registerHarness("second", validator);
  const { result } = await execute(
    aio.workflow("v", {}, ({ validate }) => validate("check", { criteria, context: { tests: "ok 12" } })),
    { runId: "run-v" },
  );
  assert.equal(result.allSatisfied, false);
  assert.equal(result.indeterminate, true);
  assert.deepEqual(result.criteria.map((c: any) => c.criterion), criteria);
  assert.equal(result.model, "c");
  assert.equal(result.output, undefined);
  assert.equal(validator.runs.length, 2);
  const [first, retry] = validator.runs;
  assert.equal(first!.permissionMode, "read-only");
  assert.equal((first!.outputSchema as any).required[0], "criteria");
  assert.match(first!.prompt, /independent validator/);
  assert.match(first!.prompt, /Do not modify anything/);
  assert.match(first!.prompt, /ok 12/);
  assert.equal(retry!.prompt, first!.prompt);

  for (const output of [
    {},
    { criteria: [entry(criteria[1]!), entry(criteria[0]!)] },
    { criteria: [entry(criteria[0]!), { ...entry(criteria[1]!), evidence: "  " }] },
    { criteria: [entry(criteria[0]!), entry(criteria[1]!, "maybe")] },
    { criteria: [entry(criteria[0]!), null] },
  ]) {
    assert.throws(() => checkValidation(output, criteria), { classification: "invalid_output" });
  }
  await assert.rejects(execute(aio.workflow("e", {}, ({ validate }) => validate("x", { criteria: [] }))), /non-empty list/);
});

test("script returns status and bounded output without a shell", async () => {
  const aio = context();
  const node = process.execPath;
  const fn = aio.workflow("s", { maxInvocations: 3 }, async ({ script }) => [
    await script("ok", node, ["-e", "console.log(process.argv[1], process.cwd(), process.env.EXTRA, process.env.INNGEST_SIGNING_KEY)", "$HOME; ls"], { env: { EXTRA: "x" } }),
    await script("fail", node, ["-e", "console.error('bad'); process.exit(3)"]),
    await script("missing", "aio-no-such-command"),
  ]);
  const { result } = await execute(fn);
  const [ok, fail, missing] = result;
  assert.deepEqual([ok.ok, ok.exitCode, ok.stdout], [true, 0, `$HOME; ls ${root} x undefined\n`]);
  assert.deepEqual([fail.ok, fail.exitCode, fail.stderr], [false, 3, "bad\n"]);
  assert.deepEqual([missing.ok, missing.exitCode], [false, null]);
  assert.match(missing.stderr, /ENOENT/);

  const big = await runScript(node, ["-e", "process.stdout.write('a'.repeat(100000) + 'END')"], { root, baseEnv: env });
  assert.ok(big.stdout.endsWith("END"));
  assert.match(big.stdout, /^\[\d+ earlier characters dropped\]\n/);
  assert.ok(big.stdout.length < SCRIPT_OUTPUT_LIMIT + 60);
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
// Starts a grandchild, reports its pid, then does `then`.
const spawner = (then: string) => [
  "-e",
  `const c = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
   require("node:fs").writeFileSync("pid", String(c.pid)); c.unref(); ${then}`,
];
const grandchild = () => Number(readFileSync(join(root, "pid"), "utf8"));
async function gone(pid: number) {
  for (let i = 0; i < 50 && alive(pid); i++) await sleep(50);
  return !alive(pid);
}

test("script stops the whole process group on timeout, abort and exit", async () => {
  const hang = spawner("setInterval(() => {}, 1000)");
  const timed = await runScript(process.execPath, hang, { root, baseEnv: env, timeoutMs: 1000 });
  assert.deepEqual([timed.ok, timed.timedOut, timed.signal], [false, true, "SIGTERM"]);
  assert.ok(await gone(grandchild()));

  rmSync(join(root, "pid"));
  const controller = new AbortController();
  const running = runScript(process.execPath, hang, { root, baseEnv: env, signal: controller.signal });
  while (!existsSync(join(root, "pid")) || !grandchild()) await sleep(20);
  controller.abort();
  await assert.rejects(running, { name: "AbortError" });
  assert.ok(await gone(grandchild()));

  const exited = await runScript(process.execPath, spawner(""), { root, baseEnv: env });
  assert.equal(exited.ok, true);
  assert.ok(await gone(grandchild()));

  const aio = context();
  await assert.rejects(
    execute(aio.workflow("t", { timeout: "1s" }, ({ script }) => script("x", process.execPath, hang))),
    /exceeded its timeout of 1s/,
  );
  assert.ok(await gone(grandchild()));
});

test("approve and ask record the pending request before waiting", async () => {
  const aio = context();
  const fn = aio.workflow("h", {}, async ({ approve, ask }) => [
    await approve("push", { message: "Push?", timeout: "1h" }),
    await approve("late", { message: "Still?" }),
    await ask("name", { question: "Which name?" }),
    await ask("silent", { question: "Hello?" }),
  ]);
  const waits: any[] = [];
  const signals: Record<string, unknown> = {
    push: { decision: "approve", comment: "go", by: "jean" },
    name: { answer: "Ada", by: "cli" },
  };
  const before = Date.now();
  const { result, steps } = await execute(fn, {
    runId: "01RUN",
    wait: (id, options) => (waits.push({ id, ...options }), signals[id] ?? null),
  });
  assert.deepEqual(result, [
    { decision: "approve", comment: "go", by: "jean" },
    { decision: "timeout" },
    { timedOut: false, answer: "Ada", by: "cli" },
    { timedOut: true },
  ]);
  assert.deepEqual(steps.slice(0, 2).map((s) => [s.op, s.id]), [["run", "aio-pending:push"], ["wait", "push"]]);
  const { capped, seconds, expiresAt, ...pending } = steps[0]!.value;
  assert.deepEqual(pending, { kind: "approval", stepId: "push", message: "Push?" });
  assert.ok(Math.abs(Date.parse(expiresAt) - before - 3_600_000) < 5000);
  assert.deepEqual(waits[0], { id: "push", name: APPROVAL_EVENT, runId: "01RUN", stepId: "push", timeoutSeconds: 3600 });
  assert.deepEqual([waits[1].timeoutSeconds, waits[2].name], [604800, ANSWER_EVENT]);
});

test("a wait never outlives the workflow timeout", async () => {
  const aio = context();
  const fn = aio.workflow("ht", { timeout: "1m" }, ({ approve }) => approve("ok", { message: "?" }));
  await assert.rejects(execute(fn, { wait: (_, options) => (assert.match(String(options.timeoutSeconds), /^(60|59)$/), null) }), /exceeded its timeout of 1m/);
});

test("reminders: a wait per interval, a notification after each, until a reply or the timeout", async () => {
  const aio = context();
  const fn = aio.workflow("r", {}, async ({ approve, ask }) => [
    await approve("ship", { message: "Ship?", timeout: "10h", remind: "4h" }),
    await ask("name", { question: "Name?", timeout: "1h", remind: "4h" }),
    await approve("quiet", { message: "Quiet?", timeout: "1h", remind: false }),
  ]);
  const waits: any[] = [];
  const { result, steps, emitted } = await execute(fn, {
    wait: (id, options) => (waits.push({ id, seconds: options.timeoutSeconds, stepId: options.stepId }), id === "ship:remind-2" ? { decision: "approve", by: "ada" } : null),
  });
  assert.deepEqual(result, [{ decision: "approve", by: "ada" }, { timedOut: true }, { decision: "timeout" }]);
  // 10h every 4h: waits of 4h, 4h and the 2h left; a reply in the third ends it.
  assert.deepEqual(waits.slice(0, 3), [
    { id: "ship", seconds: 14400, stepId: "ship" },
    { id: "ship:remind-1", seconds: 14400, stepId: "ship" },
    { id: "ship:remind-2", seconds: 7200, stepId: "ship" },
  ]);
  assert.deepEqual(steps[0]!.value.reminders, 2);
  assert.deepEqual([...emitted.keys()].filter((id) => id.includes("ship")), ["aio-pending:notify/ship", "aio-pending:notify/ship:remind-1", "aio-pending:notify/ship:remind-2"]);
  assert.equal(emitted.get("aio-pending:notify/ship:remind-2").data.reminder, 2);
  assert.equal("reminder" in emitted.get("aio-pending:notify/ship").data, false);
  // Shorter than the interval, or turned off: one wait.
  assert.deepEqual(waits.slice(3).map((w) => [w.id, w.seconds]), [["name", 3600], ["quiet", 3600]]);
  assert.equal("reminders" in steps.find((s) => s.id === "aio-pending:quiet")!.value, false);
});

test("reminders are capped, default to notifications.remind, and reject a bad interval", async () => {
  const many = context().workflow("m", {}, ({ approve }) => approve("long", { message: "?", timeout: "30d", remind: "5m" }));
  const ids: string[] = [];
  await execute(many, { wait: (id) => (ids.push(id), null) });
  assert.equal(ids.length, MAX_REMINDERS + 1);

  const home = join(temporary, "remind-config");
  mkdirSync(join(home, "aio"), { recursive: true });
  writeFileSync(join(home, "aio", "config.yaml"), "notifications:\n  remind: 2h\n  targets: []\n");
  const configured = createAioContext({ project: "demo", root, dataDir, env: { ...env, XDG_CONFIG_HOME: home }, profiles: createProfileSource(env, () => {}) });
  const fn = configured.workflow("d", {}, ({ ask }) => ask("q", { question: "?", timeout: "3h" }));
  const seconds: number[] = [];
  await execute(fn, { wait: (_, options) => (seconds.push(options.timeoutSeconds), null) });
  assert.deepEqual(seconds, [7200, 3600]);

  const bad = context().workflow("b", {}, ({ approve }) => approve("x", { message: "?", remind: "1m" }));
  await assert.rejects(execute(bad), (error: Error) => isFatal(error) && /approve\("x"\): remind must be at least 5m/.test(error.message));
});
