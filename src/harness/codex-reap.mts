// Kills every process of one codex run. A process group is not enough: codex starts each
// command in its own group or session, and killing codex reparents them. So every process of
// a run inherits an environment marker, found again in /proc (Linux). Elsewhere only the
// descendants of processes still alive are found.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

export const RUN_MARKER = "AIO_CODEX_RUN";

const POLL_MS = 25;
const KILL_TIMEOUT_MS = 5000;

type Proc = { pid: number; ppid: number; marked: boolean };

function listProcesses(entry: string): Proc[] {
  if (process.platform !== "linux") {
    const table = execFileSync("ps", ["-A", "-o", "pid=,ppid=,stat="], { encoding: "utf8" });
    return table.split("\n").flatMap((line) => {
      const [pid, ppid, stat] = line.trim().split(/\s+/);
      return pid && !stat?.startsWith("Z") ? [{ pid: Number(pid), ppid: Number(ppid), marked: false }] : [];
    });
  }
  return readdirSync("/proc").flatMap((name) => {
    if (!/^\d+$/.test(name)) return [];
    try {
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      // The command name may contain spaces and parentheses: fields start after the last ")".
      const [state, ppid] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (state === "Z") return [];
      let marked = false;
      try {
        marked = readFileSync(`/proc/${name}/environ`, "utf8").split("\0").includes(entry);
      } catch {
        // another user's or a non-dumpable process
      }
      return [{ pid: Number(name), ppid: Number(ppid), marked }];
    } catch {
      return []; // exited meanwhile
    }
  });
}

/** Live processes of a run: marked ones, `roots`, and all their descendants. Never this process. */
export function findRunProcesses(runId: string, roots: Iterable<number> = []): number[] {
  const processes = listProcesses(`${RUN_MARKER}=${runId}`);
  const wanted = new Set(roots);
  const found = new Set(processes.filter((p) => p.marked || wanted.has(p.pid)).map((p) => p.pid));
  for (let size = -1; size !== found.size; ) {
    size = found.size;
    for (const p of processes) if (found.has(p.ppid)) found.add(p.pid);
  }
  found.delete(process.pid);
  return [...found];
}

/** SIGTERM, then SIGKILL after the grace period; resolves once none is left. */
export async function killRun(runId: string, { graceMs = 1500, roots = [] as number[] } = {}): Promise<void> {
  // Remembered so that descendants without the marker are still killed once reparented.
  const known = new Set(roots);
  const signalled = new Set<number>();
  const termUntil = Date.now() + graceMs;
  const deadline = termUntil + KILL_TIMEOUT_MS;
  for (;;) {
    const pids = findRunProcesses(runId, known);
    if (!pids.length) return;
    if (Date.now() >= deadline) throw new Error(`Codex processes survived SIGKILL: ${pids.join(", ")}`);
    const force = Date.now() >= termUntil;
    for (const pid of pids) {
      known.add(pid);
      if (!force && signalled.has(pid)) continue;
      signalled.add(pid);
      try {
        process.kill(pid, force ? "SIGKILL" : "SIGTERM");
      } catch {
        // already gone
      }
    }
    await delay(POLL_MS);
  }
}
