// The daemon (spec 06.00.01): engine services plus the worker, stopped as one unit.
import { startEngine, type Engine } from "../engine/index.mts";
import { dataDir as defaultDataDir } from "../paths.mts";
import { superviseWorker } from "../worker/supervisor.mts";
import { processRef } from "./proc.mts";
import { scheduleLogPruning } from "./retention.mts";
import { hostFromEnv, portsFromEnv, retentionFromEnv, stopTimeoutFromEnv } from "./settings.mts";
import { acquireState, releaseState, writeState } from "./state.mts";

const log = (message: string) => console.log(`[daemon ${new Date().toISOString()}] ${message}`);

/** Runs until SIGTERM or SIGINT (returns 0) or until an engine service dies (returns 1). */
export async function runDaemon(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const dataDir = defaultDataDir(env);
  const stopTimeoutMs = stopTimeoutFromEnv(env);
  const ports = portsFromEnv(env);
  const host = hostFromEnv(env);
  const retentionDays = retentionFromEnv(env);

  // Installed first, so a stop requested during startup is honored.
  let requestStop!: (reason: string) => void;
  const stopRequested = new Promise<string>((resolve) => (requestStop = resolve));
  const onSignal = (signal: NodeJS.Signals) => requestStop(signal);
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  const ignore = () => {};
  process.on("SIGHUP", ignore);

  const { state, orphans } = await acquireState(dataDir, stopTimeoutMs);
  if (orphans.length) log(`stopped processes left by a previous daemon: ${orphans.join(", ")}`);
  const save = () => writeState(dataDir, state);
  let engine: Engine | undefined;
  let worker: ReturnType<typeof superviseWorker> | undefined;
  let code = 0;
  let stopPruning: (() => void) | undefined;
  try {
    save();
    engine = await startEngine({
      dataDir,
      host,
      ports,
      onSpawn: (service, pid) => {
        state[service] = processRef(pid);
        save();
      },
    });
    const clientEnv = engine.clientEnv();
    state.url = clientEnv.INNGEST_BASE_URL!;
    if (host !== "127.0.0.1") state.host = host;
    state.status = "running";
    save();
    stopPruning = scheduleLogPruning(dataDir, retentionDays, log);
    log(`engine ready, UI on ${state.url}`);
    worker = superviseWorker({
      dataDir,
      env: { ...env, ...clientEnv },
      onState: (workerState) => {
        state.worker = workerState;
        save();
      },
      onProcesses: (pids) => {
        state.workers = pids.map((pid) => state.workers.find((ref) => ref.pid === pid) ?? processRef(pid));
        save();
      },
    });
    const outcome = await Promise.race([stopRequested, engine.exited]);
    if (typeof outcome === "string") log(`received ${outcome}, stopping`);
    else {
      code = 1;
      log(`${outcome.service} exited with ${outcome.signal ?? `code ${outcome.code}`}, stopping`);
    }
  } finally {
    stopPruning?.();
    state.status = "stopping";
    save();
    await worker?.stop(stopTimeoutMs);
    await engine?.stop();
    releaseState(dataDir, state.daemon);
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
    process.off("SIGHUP", ignore);
  }
  log("stopped");
  return code;
}
