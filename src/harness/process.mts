// Stops a harness and every tool it spawned (v2 lib/harness-process.js).
// The child must have been spawned with `detached: true`, making it a process group leader.
import { spawnSync, type ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

const POLL_MS = 20;
const KILL_TIMEOUT_MS = 5000;

export type StopOptions = { graceMs?: number };

/** SIGTERM to the group, SIGKILL after the grace period; resolves once the whole group has exited. */
export async function stopProcessGroup(child: ChildProcess, { graceMs = 1500 }: StopOptions = {}): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) return; // never started

  if (process.platform === "win32") {
    const result = spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 3000 });
    if (result.status !== 0) child.kill();
    return;
  }

  // The group can outlive its leader, so watch the group rather than the child.
  if (!signalGroup(pid, "SIGTERM") || (await groupExited(pid, graceMs))) return;
  signalGroup(pid, "SIGKILL");
  if (!(await groupExited(pid, KILL_TIMEOUT_MS))) throw new Error(`Process group ${pid} survived SIGKILL`);
}

/** Returns false when no process is left in the group. */
function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

async function groupExited(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (signalGroup(pid, 0)) {
    if (Date.now() >= deadline) return false;
    await delay(POLL_MS);
  }
  return true;
}
