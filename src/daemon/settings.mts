// Daemon settings come from the environment; `daemon install` copies them into the service.
import { engine } from "../engine.mts";
import { DEFAULT_RETENTION_DAYS } from "../logs/index.mts";

/** Environment variables naming the engine ports. */
export const PORT_VARIABLES: Record<string, string> = engine.portVariables;

export function portsFromEnv(env: NodeJS.ProcessEnv): Record<string, number> {
  const ports: Record<string, number> = {};
  for (const [name, variable] of Object.entries(PORT_VARIABLES)) {
    const value = env[variable];
    if (value === undefined || value === "") continue;
    const port = Number(value);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${variable} must be a port number, got "${value}".`);
    ports[name] = port;
  }
  return ports;
}

/** How long stop waits for running steps before killing the worker. */
export function stopTimeoutFromEnv(env: NodeJS.ProcessEnv): number {
  const value = Number(env.AIO_STOP_TIMEOUT_MS);
  return Number.isFinite(value) && value > 0 ? value : 30_000;
}

/** Address the UI and API listen on. Anything but loopback exposes them without authentication. */
export function hostFromEnv(env: NodeJS.ProcessEnv): string {
  return env.AIO_HOST || "127.0.0.1";
}

export function retentionFromEnv(env: NodeJS.ProcessEnv): number {
  const value = env.AIO_LOG_RETENTION_DAYS;
  if (value === undefined || value === "") return DEFAULT_RETENTION_DAYS;
  const days = Number(value);
  if (!Number.isFinite(days) || days < 0) throw new Error(`AIO_LOG_RETENTION_DAYS must be a number of days, got "${value}".`);
  return days;
}
