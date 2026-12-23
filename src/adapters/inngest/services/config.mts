import { join, resolve } from "node:path";
import { dataDir } from "../../../paths.mts";

export type EnginePorts = {
  /** Inngest HTTP API and web UI. */
  inngest: number;
  connectGateway: number;
  connectGatewayGrpc: number;
  connectExecutorGrpc: number;
  redis: number;
};

export type EngineConfig = {
  dataDir?: string;
  /** Address of the Inngest HTTP server. Redis is always on 127.0.0.1. */
  host?: string;
  ports?: Partial<EnginePorts>;
  redisPath?: string;
  inngestPath?: string;
  /** Time allowed for each service to become ready. */
  startTimeoutMs?: number;
  /** Called as soon as each service process exists, before it is ready. */
  onSpawn?: (service: "redis" | "inngest", pid: number) => void;
};

export type ResolvedConfig = EngineConfig & {
  dataDir: string;
  host: string;
  ports: EnginePorts;
  startTimeoutMs: number;
};

export const DEFAULT_PORTS: EnginePorts = {
  inngest: 8288,
  connectGateway: 8289,
  connectGatewayGrpc: 50052,
  connectExecutorGrpc: 50053,
  redis: 6391,
};

export const REDIS_HOST = "127.0.0.1";

export function resolveConfig(config: EngineConfig = {}): ResolvedConfig {
  return {
    ...config,
    dataDir: resolve(config.dataDir ?? dataDir()),
    host: config.host ?? "127.0.0.1",
    ports: { ...DEFAULT_PORTS, ...config.ports },
    startTimeoutMs: config.startTimeoutMs ?? 60_000,
  };
}

/** "-" makes Redis read more settings (the password) from stdin, keeping them out of argv. */
export function redisArgs(config: ResolvedConfig): string[] {
  return [
    "-",
    "--port", String(config.ports.redis),
    "--bind", REDIS_HOST,
    "--dir", join(config.dataDir, "redis"),
    "--appendonly", "yes",
    "--appendfsync", "everysec",
    "--save", "",
  ];
}

/** Keys and the Redis URI are passed through the environment, never on the command line. */
export function inngestArgs(config: ResolvedConfig): string[] {
  return [
    "start",
    "--host", config.host,
    "--port", String(config.ports.inngest),
    "--connect-gateway-port", String(config.ports.connectGateway),
    "--connect-gateway-grpc-port", String(config.ports.connectGatewayGrpc),
    "--connect-executor-grpc-port", String(config.ports.connectExecutorGrpc),
    "--sqlite-dir", join(config.dataDir, "inngest"),
  ];
}
