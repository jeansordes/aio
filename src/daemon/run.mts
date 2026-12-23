// The daemon (spec 06.00.01): engine services plus the worker, stopped as one unit.
import type { EngineServices } from "../core/engine.mts";
import { engine as adapter } from "../engine.mts";
import { dataDir as defaultDataDir } from "../paths.mts";
import { startWebServer, webPortFromEnv, type WebServer } from "../web/server.mts";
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
  const webPort = webPortFromEnv(env);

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
  let engine: EngineServices | undefined;
  let worker: ReturnType<typeof superviseWorker> | undefined;
  let code = 0;
  let stopPruning: (() => void) | undefined;
  let web: WebServer | undefined;
  try {
    save();
    state.engine = adapter.name;
    engine = await adapter.start({
      dataDir,
      host,
      ports,
      env,
      onSpawn: (service, pid) => {
        state.services = [...state.services.filter((s) => s.service !== service), { service, ref: processRef(pid) }];
        save();
      },
    });
    const workerEnv = engine.workerEnv();
    state.url = engine.url;
    state.isolation = engine.isolation;
    if (host !== "127.0.0.1") state.host = host;
    state.status = "running";
    save();
    stopPruning = scheduleLogPruning(dataDir, retentionDays, log);
    // The web view is a convenience: the daemon runs without it.
    try {
      web = await startWebServer({ dataDir, host, port: webPort, client: adapter.client(dataDir, engine.url), workflows: () => state.worker?.workflows ?? [], env });
      state.web = web.url;
      save();
      log(`web view on ${web.url}`);
    } catch (error) {
      log(`warning: web view not started on port ${webPort}: ${error instanceof Error ? error.message : String(error)}`);
    }
    log(`engine ready, UI on ${state.url}`);
    if (engine.isolation.mode === "none") {
      log(`warning: engine ports ${engine.isolation.exposedPorts.join(", ")} listen on every interface (${engine.isolation.reason})`);
    }
    worker = superviseWorker({
      dataDir,
      env: { ...env, ...workerEnv },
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
    await web?.close();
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
