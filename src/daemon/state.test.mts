import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { DaemonNotRunningError, formatStatus, requireDaemon, stopDaemon } from "./control.mts";
import { isAlive, processRef } from "./proc.mts";
import { acquireState, daemonRunning, readState, releaseState, stateFile, writeState, type DaemonState } from "./state.mts";

const directory = mkdtempSync(join(tmpdir(), "aio-state-"));
const children: ReturnType<typeof spawn>[] = [];
after(() => {
  for (const child of children) child.kill("SIGKILL");
  rmSync(directory, { recursive: true, force: true });
});

/** A process standing in for a service; `stubborn` ignores SIGTERM. */
async function fake(stubborn = false) {
  const script = `${stubborn ? "process.on('SIGTERM',()=>{});" : ""}console.log('up');setInterval(()=>{},1000)`;
  const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "ignore"] });
  children.push(child);
  await new Promise((resolve) => child.stdout!.once("data", resolve));
  return processRef(child.pid!);
}

const deadDaemon = (change: Partial<DaemonState>): DaemonState => ({
  daemon: { pid: process.pid, start: "another-process" },
  status: "running",
  startedAt: "",
  stopTimeoutMs: 1000,
  workers: [],
  ...change,
});

test("a start stops the orphans of a dead daemon, and only them", async () => {
  const redis = await fake();
  const inngest = await fake();
  const unrelated = await fake();
  writeState(directory, deadDaemon({ redis, inngest, workers: [{ pid: unrelated.pid, start: "reused-pid" }] }));
  assert.equal(daemonRunning(directory), undefined);

  const { state, orphans } = await acquireState(directory, 1000);
  assert.deepEqual(orphans, [`inngest (pid ${inngest.pid})`, `redis (pid ${redis.pid})`]);
  assert.equal(isAlive(redis) || isAlive(inngest), false);
  assert.equal(isAlive(unrelated), true);
  await assert.rejects(acquireState(directory, 1000), /already running/);
  releaseState(directory, state.daemon);
  assert.equal(readState(directory), undefined);
});

test("stop cleans up after a dead daemon", async () => {
  const redis = await fake();
  writeState(directory, deadDaemon({ redis }));
  assert.match(formatStatus(readState(directory), false), /not running \(a previous daemon/);
  assert.throws(() => requireDaemon(directory), DaemonNotRunningError);
  assert.equal(await stopDaemon(directory), "cleaned");
  assert.equal(isAlive(redis), false);
  assert.equal(await stopDaemon(directory), "not_running");
});

test("stop signals the daemon and waits for it", async () => {
  const daemon = await fake();
  writeState(directory, deadDaemon({ daemon }));
  assert.equal(await stopDaemon(directory), "stopped");
  assert.equal(isAlive(daemon), false);
  assert.throws(() => readFileSync(stateFile(directory)), /ENOENT/);
});
