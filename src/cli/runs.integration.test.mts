// The run commands on a real daemon. AIO_INTEGRATION=1 node --experimental-strip-types --test <this file>
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isAlive } from "../daemon/proc.mts";
import { readState } from "../daemon/state.mts";
import { portIsFree } from "../adapters/inngest/services/net.mts";

const enabled = process.env.AIO_INTEGRATION === "1";
const repository = fileURLToPath(new URL("../..", import.meta.url));
const temporary = enabled ? realpathSync(mkdtempSync(join(tmpdir(), "aio-runs-it-"))) : "";
const dataDir = join(temporary, "data");
const root = join(temporary, "demo");
const ports = { AIO_PORT_INNGEST: "38288", AIO_PORT_CONNECT_GATEWAY: "38289", AIO_PORT_CONNECT_GATEWAY_GRPC: "35052", AIO_PORT_CONNECT_EXECUTOR_GRPC: "35053", AIO_PORT_REDIS: "36391" };
const env: NodeJS.ProcessEnv = { ...process.env, ...ports, AIO_DATA_DIR: dataDir, XDG_CONFIG_HOME: join(temporary, "config"), AIO_NO_UPDATE_CHECK: "1", AIO_STOP_TIMEOUT_MS: "10000" };
const bin = join(repository, "bin", "aio.js");

const aio = (...args: string[]) => {
  const result = spawnSync(process.execPath, [bin, ...args], { cwd: root, env, encoding: "utf8", timeout: 200_000 });
  return { code: result.status, output: result.stdout + result.stderr, stdout: result.stdout.trim() };
};
const ok = (...args: string[]) => {
  const result = aio(...args);
  assert.equal(result.code, 0, `aio ${args.join(" ")}\n${result.output}`);
  return result.stdout;
};

/** A command left running, to check that it ends with the run. */
function background(...args: string[]) {
  const child = spawn(process.execPath, [bin, ...args], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (data) => (output += data));
  child.stderr.on("data", (data) => (output += data));
  const exit = new Promise<number | null>((done) => child.on("close", done));
  return { child, exit, output: () => output };
}

async function until(what: string, probe: () => string, pattern: RegExp): Promise<string> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const value = probe();
    if (pattern.test(value)) return value;
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}\n${value}`);
    await sleep(300);
  }
}

// Inngest primitives only, with the pending record convention of src/events.mts.
const workflow = () => `import { withEventLog } from ${JSON.stringify(pathToFileURL(join(repository, "dist", "logs", "index.mjs")).href)};

export default (aio: any) =>
  aio.workflow("gated", { input: (d: any) => { if (typeof d.name !== "string") throw new Error("name is required"); return d; } },
    async ({ input, step, runId }: any) => {
      await step.run("work", () =>
        withEventLog(aio.createFakeHarness({ events: [{ type: "assistant_message", text: "working for " + input.name }] }),
          { dataDir: process.env.AIO_DATA_DIR, runId, stepId: "work", attempt: 1 })
          .run({ prompt: "Work", cwd: aio.root, model: "fake", permissionMode: "edit" }));
      const wait = async (kind: string, id: string, event: string, message: string) => {
        await step.run("aio-pending:" + id, () => ({ kind, stepId: id, message }));
        return step.waitForEvent(id, { event, timeout: "5m", if: "async.data.runId == '" + runId + "' && async.data.stepId == '" + id + "'" });
      };
      const decision = await wait("approval", "gate", "aio/approval", "Ship it?");
      const reply = await wait("question", "colour", "aio/answer", "Which colour?");
      return { decision: decision?.data.decision, answer: reply?.data.answer };
    });
`;

before(() => {
  if (!enabled) return;
  // tsc emits even when unrelated files have errors.
  try {
    execFileSync("npm", ["run", "--silent", "build"], { cwd: repository, stdio: "pipe" });
  } catch {}
  mkdirSync(join(root, ".aio", "workflows"), { recursive: true });
  writeFileSync(join(root, "package.json"), "{}");
  writeFileSync(join(root, ".aio", "workflows", "gated.ts"), workflow());
});

after(() => {
  if (!enabled) return;
  aio("daemon", "stop");
  rmSync(temporary, { recursive: true, force: true });
});

test("run, status, approve, answer, logs, watch, open and cancel", { skip: !enabled, timeout: 300_000 }, async () => {
  assert.match(aio("status").output, /daemon is not running/);
  ok("daemon", "start");
  const state = readState(dataDir)!;
  const processes = [state.daemon, state.redis!, state.inngest!, ...state.workers];

  assert.match(aio("run", "gated", "{}").output, /Invalid workflow input: name is required/);
  const runId = ok("run", "gated", '{"name":"Ada"}');
  assert.match(runId, /^[0-9A-Z]{26}$/);
  const status = () => ok("status", runId);
  const pending = await until("the approval", status, /approval "gate": Ship it\?/);
  assert.match(pending, /Status: waiting/);
  assert.match(pending, /completed\s+work/);
  assert.match(pending, /waiting\s+gate/);
  assert.match(ok("ls"), new RegExp(`demo/gated  \\(gated\\.ts\\)[\\s\\S]*${runId}\\s+demo/gated\\s+waiting`));

  const follow = background("logs", runId, "--follow");
  const watch = background("watch", runId);
  assert.match(ok("approve", runId, "-m", "fine"), /Approved "gate"/);
  await until("the question", status, /question "colour": Which colour\?/);
  assert.match(ok("answer", runId, "deep blue"), /Answered "colour"/);
  const done = await until("the end of the run", status, /Status: completed/);
  assert.match(done, /approved by \S+: fine/);
  assert.match(done, /answered by \S+: deep blue/);
  assert.match(done, /"decision": "approve",\s+"answer": "deep blue"/);

  assert.match(ok("logs", runId), /== work \(attempt 1\)[\s\S]*agent working for Ada[\s\S]*end success/);
  assert.equal(await follow.exit, 0, follow.output());
  assert.match(follow.output(), /agent working for Ada/);
  assert.equal(await watch.exit, 0, watch.output());
  assert.match(watch.output(), /status: waiting[\s\S]*status: completed[\s\S]*Output:/);
  assert.equal(ok("open", runId).split("\n")[0], `http://127.0.0.1:38288/run?runID=${runId}`);

  const second = ok("run", "demo/gated", '{"name":"Bob"}');
  await until("the second approval", () => ok("status", second), /approval "gate"/);
  assert.equal(ok("cancel", second), `Cancelled run ${second}.`);
  const cancelled = ok("status", second);
  assert.match(cancelled, /Status: cancelled/);
  assert.doesNotMatch(cancelled, /Pending:/);
  assert.match(aio("approve", second).output, /\(cancelled\) has no pending approval/);
  assert.match(aio("cancel", runId).output, /already ended \(completed\)/);
  assert.match(aio("status", "01MAG8SD6BQRRSRC8Y96ACSZXJ").output, /Run not found/);

  ok("daemon", "stop");
  assert.deepEqual(processes.filter(isAlive), []);
  for (const port of Object.values(ports)) assert.equal(await portIsFree(Number(port)), true, `port ${port}`);
});
