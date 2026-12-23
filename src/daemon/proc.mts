// Process identity: a PID alone may have been reused, so it is paired with the process start time.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

export type ProcessRef = { pid: number; start: string };

/** Start time of a running process; undefined when it is gone or a zombie. */
export function processStart(pid: number): string | undefined {
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // Fields after the command name, which may contain spaces: state is the 1st, start time the 20th.
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return fields[0] === "Z" || fields[0] === "X" ? undefined : fields[19];
    }
    const [state, ...start] = execFileSync("ps", ["-o", "state=,lstart=", "-p", String(pid)], { encoding: "utf8" })
      .trim()
      .split(/\s+/);
    return !state || state.startsWith("Z") ? undefined : start.join(" ");
  } catch {
    return undefined;
  }
}

export const processRef = (pid: number): ProcessRef => ({ pid, start: processStart(pid) ?? "" });

export const isAlive = (ref: ProcessRef): boolean => ref.start !== "" && processStart(ref.pid) === ref.start;

export function signalProcess(ref: ProcessRef, signal: NodeJS.Signals): void {
  if (!isAlive(ref)) return;
  try {
    process.kill(ref.pid, signal);
  } catch {}
}

export async function waitForExit(ref: ProcessRef, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (isAlive(ref)) {
    if (Date.now() > deadline) return false;
    await sleep(50);
  }
  return true;
}

/** SIGTERM, then SIGKILL after timeoutMs. */
export async function stopProcess(ref: ProcessRef, timeoutMs: number): Promise<void> {
  signalProcess(ref, "SIGTERM");
  if (await waitForExit(ref, timeoutMs)) return;
  signalProcess(ref, "SIGKILL");
  await waitForExit(ref, 5000);
}
