// Daemon settings come from the environment; `daemon install` copies them into the service.
import type { EnginePorts } from "../engine/index.mts";
import { DEFAULT_RETENTION_DAYS } from "../logs/index.mts";

export const PORT_VARIABLES: Record<keyof EnginePorts, string> = {
  inngest: "AIO_PORT_INNGEST",
  connectGateway: "AIO_PORT_CONNECT_GATEWAY",
  connectGatewayGrpc: "AIO_PORT_CONNECT_GATEWAY_GRPC",
  connectExecutorGrpc: "AIO_PORT_CONNECT_EXECUTOR_GRPC",
  redis: "AIO_PORT_REDIS",
};

export function portsFromEnv(env: NodeJS.ProcessEnv): Partial<EnginePorts> {
  const ports: Partial<EnginePorts> = {};
  for (const [name, variable] of Object.entries(PORT_VARIABLES)) {
    const value = env[variable];
    if (value === undefined || value === "") continue;
    const port = Number(value);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${variable} must be a port number, got "${value}".`);
    ports[name as keyof EnginePorts] = port;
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
