// start, stop and status of the background daemon.
import { spawn } from "node:child_process";
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { nodeFlags, sibling } from "../runtime.mts";
import { processRef, signalProcess, waitForExit } from "./proc.mts";
import { daemonRunning, readState, stateFile, stopOrphans, type DaemonState } from "./state.mts";

export const daemonLog = (dataDir: string) => join(dataDir, "logs", "daemon.log");

export class DaemonNotRunningError extends Error {
  constructor() {
    super("The aio daemon is not running. Start it with: aio daemon start");
  }
}

/** For every command that needs the daemon. */
export function requireDaemon(dataDir: string): DaemonState {
  const state = daemonRunning(dataDir);
  if (!state || state.status !== "running") throw new DaemonNotRunningError();
  return state;
}

const settled = (state: DaemonState | undefined) => state?.status === "running" && state.worker?.status !== "starting";

export async function startDaemon(
  dataDir: string,
  env: NodeJS.ProcessEnv,
  timeoutMs = 150_000,
): Promise<{ state: DaemonState; alreadyRunning: boolean }> {
  const running = daemonRunning(dataDir);
  if (running) return { state: running, alreadyRunning: true };
  mkdirSync(join(dataDir, "logs"), { recursive: true, mode: 0o700 });
  const logFile = daemonLog(dataDir);
  const out = openSync(logFile, "a", 0o600);
  const offset = fstatSync(out).size;
  const entry = fileURLToPath(sibling(import.meta.url, "entry"));
  const child = spawn(process.execPath, [...nodeFlags(), entry], { env, detached: true, stdio: ["ignore", out, out] });
  closeSync(out);
  let exited = false;
  child.once("exit", () => (exited = true));
  child.once("error", () => (exited = true));
  child.unref();
  const deadline = Date.now() + timeoutMs;
  const failure = (reason: string) => {
    const tail = readFileSync(logFile).subarray(offset).toString("utf8").trim().split("\n").slice(-25).join("\n");
    return new Error(`The aio daemon ${reason} (log: ${logFile})\n${tail}`);
  };
  for (;;) {
    const state = readState(dataDir);
    if (state && state.daemon.pid === child.pid && settled(state)) return { state, alreadyRunning: false };
    if (exited) throw failure("failed to start");
    if (Date.now() > deadline) {
      signalProcess(processRef(child.pid!), "SIGTERM");
      throw failure(`was not ready after ${timeoutMs} ms`);
    }
    await sleep(200);
  }
}

/** Graceful stop, forced once the bounded wait is over. */
export async function stopDaemon(dataDir: string): Promise<"stopped" | "forced" | "not_running" | "cleaned"> {
  const state = readState(dataDir);
  if (!state) return "not_running";
  const running = daemonRunning(dataDir);
  let forced = false;
  if (running) {
    signalProcess(state.daemon, "SIGTERM");
    // The worker drain, then 10 s per engine service, then a margin.
    if (!(await waitForExit(state.daemon, state.stopTimeoutMs + 30_000))) {
      forced = true;
      signalProcess(state.daemon, "SIGKILL");
      await waitForExit(state.daemon, 5000);
    }
  }
  // Nothing to do after a clean stop; otherwise re-read for the latest process list.
  const left = readState(dataDir);
  let orphans: string[] = [];
  if (left && left.daemon.pid === state.daemon.pid) {
    orphans = await stopOrphans(left);
    rmSync(stateFile(dataDir), { force: true });
  }
  if (!running) return orphans.length ? "cleaned" : "not_running";
  return forced ? "forced" : "stopped";
}

/** Spec 07.02.01: say when engine ports are reachable from other machines. */
export function isolationLines(isolation: DaemonState["isolation"]): string[] {
  if (!isolation) return [];
  if (isolation.mode === "namespace") return [`isolation:  private network namespace (only the UI and gateway are relayed)`];
  return [
    `isolation:  none (${isolation.reason ?? "unavailable"})`,
    `warning:    ports ${isolation.exposedPorts.join(", ")} listen on every interface; block them with a firewall`,
  ];
}

export function formatStatus(state: DaemonState | undefined, running: boolean): string {
  if (!state || !running) {
    const stale = state ? " (a previous daemon did not stop cleanly; the next start cleans up)" : "";
    return `aio daemon: not running${stale}`;
  }
  const worker = state.worker;
  const label = (name: string) => `${name}:`.padEnd(12);
  const lines = [
    `aio daemon: ${state.status} (pid ${state.daemon.pid}, since ${state.startedAt})`,
    ...(state.services.length
      ? state.services.map(({ service, ref }) => `${label(service)}pid ${ref.pid}`)
      : [`${label("engine")}starting`]),
    `${label("worker")}${worker ? `${worker.status}${worker.pid ? ` (pid ${worker.pid})` : ""}, ${worker.workflows.length} workflow(s)` : "starting"}`,
    ...(state.web ? [`${label("web")}${state.web}`] : []),
    `${label(state.web ? "engine UI" : "UI")}${state.url ?? "not ready"}${state.host ? ` (listening on ${state.host})` : ""}`,
    ...isolationLines(state.isolation),
  ];
  if (worker?.message) lines.push(`worker error: ${worker.message}`);
  for (const workflow of worker?.workflows ?? []) {
    lines.push(`  ${workflow.id}`);
    for (const warning of workflow.graphWarnings ?? []) lines.push(`    graph: ${warning}`);
  }
  for (const error of worker?.errors ?? []) lines.push(`  failed to load ${error.file}: ${error.message}`);
  return lines.join("\n");
}
