// PID file of the daemon (spec 06.00.01): who is running, and which processes to stop if it died.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { IsolationReport } from "../core/engine.mts";
import type { WorkerState } from "../worker/supervisor.mts";
import { isAlive, processRef, stopProcess, type ProcessRef } from "./proc.mts";

export type DaemonState = {
  daemon: ProcessRef;
  status: "starting" | "running" | "stopping";
  startedAt: string;
  stopTimeoutMs: number;
  /** Engine adapter name. */
  engine?: string;
  /** Engine UI and API. */
  url?: string;
  /** aio's web view (spec 06.08.02). */
  web?: string;
  /** Listening address, when it is not the default loopback one. */
  host?: string;
  /** Engine processes, in start order. */
  services: { service: string; ref: ProcessRef }[];
  isolation?: IsolationReport;
  workers: ProcessRef[];
  worker?: WorkerState;
};

export const stateFile = (dataDir: string) => join(dataDir, "daemon.json");

/** State files written before 07.00.02 named the Redis and Inngest processes. */
type LegacyState = { redis?: ProcessRef; inngest?: ProcessRef };

export function readState(dataDir: string): DaemonState | undefined {
  try {
    const state = JSON.parse(readFileSync(stateFile(dataDir), "utf8")) as DaemonState & LegacyState;
    if (typeof state?.daemon?.pid !== "number") return undefined;
    if (!Array.isArray(state.services)) {
      state.services = (["redis", "inngest"] as const).flatMap((service) => (state[service] ? [{ service, ref: state[service]! }] : []));
    }
    return state;
  } catch {
    return undefined;
  }
}

export function writeState(dataDir: string, state: DaemonState): void {
  const temporary = `${stateFile(dataDir)}.${process.pid}`;
  writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, stateFile(dataDir));
}

export const daemonRunning = (dataDir: string): DaemonState | undefined => {
  const state = readState(dataDir);
  return state && isAlive(state.daemon) ? state : undefined;
};

/** Stops what a dead daemon left behind: workers first, then the engine services in reverse order. */
export async function stopOrphans(state: DaemonState, timeoutMs = 10_000): Promise<string[]> {
  const stopped: string[] = [];
  const groups: [string, ProcessRef[]][] = [
    ["worker", state.workers ?? []],
    ...(state.services ?? []).toReversed().map(({ service, ref }): [string, ProcessRef[]] => [service, [ref]]),
  ];
  for (const [name, refs] of groups) {
    const alive = refs.filter(isAlive);
    await Promise.all(alive.map((ref) => stopProcess(ref, timeoutMs)));
    stopped.push(...alive.map((ref) => `${name} (pid ${ref.pid})`));
  }
  return stopped;
}

/**
 * Claims the PID file for this process. Fails while another daemon runs; stops the orphans of a
 * dead one first.
 */
export async function acquireState(dataDir: string, stopTimeoutMs: number): Promise<{ state: DaemonState; orphans: string[] }> {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const state: DaemonState = {
    daemon: processRef(process.pid),
    status: "starting",
    startedAt: new Date().toISOString(),
    stopTimeoutMs,
    services: [],
    workers: [],
  };
  const orphans: string[] = [];
  for (let tries = 0; tries < 3; tries++) {
    try {
      writeFileSync(stateFile(dataDir), JSON.stringify(state), { mode: 0o600, flag: "wx" });
      return { state, orphans };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const previous = readState(dataDir);
    if (previous && isAlive(previous.daemon)) {
      throw new Error(`The aio daemon is already running (pid ${previous.daemon.pid}).`);
    }
    if (previous) orphans.push(...(await stopOrphans(previous)));
    rmSync(stateFile(dataDir), { force: true });
  }
  throw new Error(`Could not claim ${stateFile(dataDir)}.`);
}

/** Removes the PID file only if it is still ours. */
export function releaseState(dataDir: string, daemon: ProcessRef): void {
  const state = readState(dataDir);
  if (state?.daemon.pid === daemon.pid && state.daemon.start === daemon.start) rmSync(stateFile(dataDir), { force: true });
}
