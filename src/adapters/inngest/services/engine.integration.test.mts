// Real Redis + Inngest + Connect worker: AIO_INTEGRATION=1. Takes about four minutes.
// This file is also the worker's entry point (when AIO_TEST_LOG is set).
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Inngest } from "inngest";
import { connect } from "inngest/connect";
import { startEngine, type Engine } from "./engine.mts";
import { ensureKeys } from "./keys.mts";
import { redisPing } from "./net.mts";

const ports = { inngest: 18288, connectGateway: 18289, connectGatewayGrpc: 15052, connectExecutorGrpc: 15053, redis: 16391 };
const EVENT = "aio/test.durable";

async function runWorker(log: string) {
  const inngest = new Inngest({ id: "aio-engine-test" });
  const fn = inngest.createFunction({ id: "durable", triggers: [{ event: EVENT }] }, async ({ step }) => {
    for (let i = 1; i <= 4; i++) {
      await step.run(`step-${i}`, async () => {
        appendFileSync(log, `START ${i} ${Date.now()}\n`);
        await sleep(15_000);
        appendFileSync(log, `END ${i} ${Date.now()}\n`);
        return i;
      });
    }
    return "done";
  });
  await connect({ apps: [{ client: inngest, functions: [fn] }], instanceId: "aio-engine-test-worker" });
  process.stdout.write("ready\n");
}

function startWorker(engine: Engine, log: string): Promise<ChildProcess> {
  const child = spawn(
    process.execPath,
    ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", fileURLToPath(import.meta.url)],
    { env: { ...process.env, ...engine.clientEnv(), AIO_TEST_LOG: log, NODE_TEST_CONTEXT: "" }, stdio: ["ignore", "pipe", "pipe"] },
  );
  return new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`worker not ready:\n${output}`));
    }, 60_000);
    const read = (data: Buffer) => {
      output += data;
      if (/^ready$/m.test(output)) {
        clearTimeout(timer);
        resolve(child);
      }
    };
    child.stdout!.on("data", read);
    child.stderr!.on("data", read);
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`worker exited with ${code}:\n${output}`));
    });
  });
}

function killHard(pid: number | undefined) {
  if (pid === undefined) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

async function until<T>(what: string, timeoutMs: number, probe: () => Promise<T | undefined> | T | undefined): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(500);
  }
}

if (process.env.AIO_TEST_LOG) {
  await runWorker(process.env.AIO_TEST_LOG);
} else {
  const skip = process.env.AIO_INTEGRATION === "1" ? false : "set AIO_INTEGRATION=1";
  test("a run interrupted by kill -9 of every service resumes without replaying steps", { skip, timeout: 600_000 }, async (t) => {
    const dataDir = mkdtempSync(join(tmpdir(), "aio-engine-it-"));
    const log = join(dataDir, "steps.log");
    const lines = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
    const count = (prefix: string) => lines().filter((line) => line.startsWith(`${prefix} `)).length;
    const t0 = Date.now();
    const mark = (what: string) => t.diagnostic(`+${((Date.now() - t0) / 1000).toFixed(1)}s ${what}`);
    let engine: Engine | undefined;
    let worker: ChildProcess | undefined;
    try {
      engine = await startEngine({ dataDir, ports });
      worker = await startWorker(engine, log);
      mark("engine and worker ready");
      const { redisPassword } = ensureKeys(dataDir);
      assert.equal(await redisPing(ports.redis, redisPassword), true);
      assert.equal(await redisPing(ports.redis, "wrong"), false);
      for (const pid of Object.values(engine.pids)) {
        assert.ok(!readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(redisPassword), "password in argv");
      }

      const env = engine.clientEnv();
      const sent = await fetch(`${env.INNGEST_BASE_URL}/e/${env.INNGEST_EVENT_KEY}`, {
        method: "POST",
        body: JSON.stringify({ name: EVENT, data: {} }),
      });
      const eventId = ((await sent.json()) as { ids: string[] }).ids[0]!;

      await until("step 3 to start", 120_000, () => (count("START 3") ? true : undefined));
      assert.equal(count("END 2"), 1);
      await sleep(2000); // Let Redis reach its once-a-second fsync.
      const killed = [engine.pids.redis, engine.pids.inngest, worker.pid!];
      killed.forEach(killHard);
      mark("kill -9 of redis, inngest and worker during step 3");
      await engine.stop();
      await sleep(1000);
      assert.equal(count("END 3"), 0);

      engine = await startEngine({ dataDir, ports });
      worker = await startWorker(engine, log);
      mark("restarted");
      let resumed = false;
      const run = await until("the run to complete", 360_000, async () => {
        if (!resumed && count("START 3") === 2) {
          resumed = true;
          mark("step 3 re-executed");
        }
        const response = await fetch(`${env.INNGEST_BASE_URL}/v1/events/${eventId}/runs`, {
          headers: { Authorization: `Bearer ${env.INNGEST_SIGNING_KEY}` },
        });
        const [first] = ((await response.json()) as { data?: { status: string }[] }).data ?? [];
        if (first && ["Failed", "Cancelled"].includes(first.status)) throw new Error(`run ${first.status}`);
        return first?.status === "Completed" ? first : undefined;
      });
      mark(`run ${run.status}`);
      t.diagnostic(lines().join(" | "));
      for (const step of [1, 2]) {
        assert.equal(count(`START ${step}`), 1, `step ${step} started once`);
        assert.equal(count(`END ${step}`), 1, `step ${step} ended once`);
      }
      assert.equal(count("START 3"), 2);
      assert.equal(count("END 3"), 1);
      assert.equal(count("END 4"), 1);
    } finally {
      worker?.kill("SIGKILL");
      await engine?.stop({ timeoutMs: 5000 });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
}
