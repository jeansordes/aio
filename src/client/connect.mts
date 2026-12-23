// Client of the engine run by the daemon, for the run commands (spec 06.05.00).
import type { EngineClient } from "../core/engine.mts";
import { requireDaemon } from "../daemon/control.mts";
import { engine } from "../engine.mts";

export { isEnded, RunNotFoundError, type EngineClient, type Run, type RunView } from "../core/engine.mts";

/** Client of the running daemon; throws DaemonNotRunningError without one. */
export function connectDaemon(dataDir: string): EngineClient {
  const { url } = requireDaemon(dataDir);
  if (!url) throw new Error("The aio daemon has no engine URL yet. See: aio daemon status");
  return engine.client(dataDir, url);
}
