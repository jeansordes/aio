import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, fchmodSync, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { resolveBinaries } from "./binaries.mts";
import { inngestArgs, redisArgs, REDIS_HOST, resolveConfig, type EngineConfig, type ResolvedConfig } from "./config.mts";
import { ensureKeys, privateDir, type EngineKeys } from "./keys.mts";
import { portIsFree, redisPing } from "./net.mts";

export type ServiceName = "redis" | "inngest";
export type ServiceExit = { service: ServiceName; code: number | null; signal: NodeJS.Signals | null };

export type Engine = {
  config: ResolvedConfig;
  pids: Record<ServiceName, number>;
  /** Resolves when a service exits without stop() having been called. */
  exited: Promise<ServiceExit>;
  /** Environment for SDK clients and Connect workers. Contains the keys. */
  clientEnv(): Record<string, string>;
  /**
   * Stops Inngest then Redis. Each gets SIGTERM, then SIGKILL after timeoutMs (default 10 s).
   * Killing Inngest with steps in flight is safe: they resume from Redis on the next start.
   */
  stop(options?: { timeoutMs?: number }): Promise<void>;
};

type Service = {
  name: ServiceName;
  child: ChildProcess;
  exit: Promise<ServiceExit>;
  done: () => boolean;
  logFile: string;
  /** Size of the log before this start, so errors only quote this run. */
  logOffset: number;
  spawnError?: Error;
};

function logTail(service: Service): string {
  const text = readFileSync(service.logFile).subarray(service.logOffset).toString("utf8").trim();
  return text.split("\n").slice(-20).join("\n");
}

function launch(
  name: ServiceName,
  binary: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  config: ResolvedConfig,
  input = "",
): Service {
  const logFile = join(config.dataDir, "logs", `${name}.log`);
  const log = openSync(logFile, "a", 0o600);
  try {
    fchmodSync(log, 0o600);
    const logOffset = fstatSync(log).size;
    // Own process group: a Ctrl-C in the terminal reaches the daemon only, which stops services in order.
    const child = spawn(binary, args, { cwd: join(config.dataDir, name), env, stdio: ["pipe", log, log], detached: true });
    if (child.pid !== undefined) config.onSpawn?.(name, child.pid);
    // A process that exits without reading is reported through its exit, not here.
    child.stdin!.on("error", () => {});
    child.stdin!.end(input);
    let done = false;
    let resolve!: (exit: ServiceExit) => void;
    const exit = new Promise<ServiceExit>((r) => (resolve = r));
    const service: Service = { name, child, exit, done: () => done, logFile, logOffset };
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      done = true;
      resolve({ service: name, code, signal });
    };
    child.once("exit", finish);
    child.on("error", (error) => {
      // Without a pid the process never started and "exit" will not fire.
      if (child.pid === undefined) {
        service.spawnError = error;
        finish(null, null);
      }
    });
    return service;
  } finally {
    closeSync(log);
  }
}

async function waitReady(service: Service, ready: () => Promise<boolean>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const fail = (reason: string) =>
    new Error(`${service.name} ${reason} (log: ${service.logFile})\n${service.spawnError?.message ?? logTail(service)}`);
  for (;;) {
    if (service.done()) {
      const { code, signal } = await service.exit;
      throw fail(`exited during startup with ${signal ?? `code ${code}`}`);
    }
    if ((await ready()) && !service.done()) return;
    if (Date.now() > deadline) throw fail(`was not ready after ${timeoutMs} ms`);
    await sleep(100);
  }
}

async function terminate(service: Service, timeoutMs: number): Promise<void> {
  if (service.done()) return;
  service.child.kill("SIGTERM");
  const timer = setTimeout(() => service.child.kill("SIGKILL"), timeoutMs);
  await service.exit;
  clearTimeout(timer);
}

async function checkPorts(config: ResolvedConfig): Promise<void> {
  const { ports, host } = config;
  if (new Set(Object.values(ports)).size !== Object.values(ports).length) {
    throw new Error(`Engine ports must be distinct: ${JSON.stringify(ports)}`);
  }
  for (const [name, port] of Object.entries(ports)) {
    // Inngest listens on every interface for its gateway and gRPC ports.
    const address = name === "inngest" ? host : name === "redis" ? REDIS_HOST : undefined;
    if (!(await portIsFree(port, address))) {
      throw new Error(`Port ${port} (${name}) is already in use. Stop the process using it or configure another port.`);
    }
  }
}

export async function httpOk(url: string): Promise<boolean> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(1000) });
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}

/** Address a local client uses to reach a server bound to `host`. */
export function clientHost(host: string): string {
  if (host === "0.0.0.0") return "127.0.0.1";
  if (host === "::") return "[::1]";
  return host.includes(":") ? `[${host}]` : host;
}

/** Environment for SDK clients and Connect workers reaching the engine at `host`. */
export function clientEnvFor(host: string, ports: ResolvedConfig["ports"], keys: EngineKeys): Record<string, string> {
  return {
    INNGEST_DEV: "0",
    INNGEST_BASE_URL: `http://${clientHost(host)}:${ports.inngest}`,
    INNGEST_EVENT_KEY: keys.eventKey,
    INNGEST_SIGNING_KEY: keys.signingKey,
    INNGEST_CONNECT_GATEWAY_URL: `ws://${clientHost(host)}:${ports.connectGateway}/v0/connect`,
  };
}

function serverEnv(config: ResolvedConfig, keys: EngineKeys): NodeJS.ProcessEnv {
  // Inherited INNGEST_* variables must not reconfigure the server.
  const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith("INNGEST_"));
  return {
    ...Object.fromEntries(inherited),
    INNGEST_EVENT_KEY: keys.eventKey,
    INNGEST_SIGNING_KEY: keys.signingKey,
    INNGEST_REDIS_URI: `redis://:${keys.redisPassword}@${REDIS_HOST}:${config.ports.redis}`,
    DO_NOT_TRACK: "1",
  };
}

export async function startEngine(options: EngineConfig = {}): Promise<Engine> {
  const config = resolveConfig(options);
  const binaries = resolveBinaries(config);
  const keys = ensureKeys(config.dataDir);
  for (const name of ["redis", "inngest", "logs"]) privateDir(join(config.dataDir, name));
  await checkPorts(config);

  const services: Service[] = [];
  let stopping: Promise<void> | undefined;
  // Best effort against orphans if the daemon exits without calling stop().
  const killOnExit = () => services.forEach((s) => s.done() || s.child.kill("SIGTERM"));
  const stop = ({ timeoutMs = 10_000 } = {}) =>
    (stopping ??= (async () => {
      for (const service of services.toReversed()) await terminate(service, timeoutMs);
      process.off("exit", killOnExit);
    })());
  process.on("exit", killOnExit);

  const base = `http://${clientHost(config.host)}:${config.ports.inngest}`;
  try {
    const redis = launch("redis", binaries.redis, redisArgs(config), process.env, config, `requirepass ${keys.redisPassword}\n`);
    services.push(redis);
    await waitReady(redis, () => redisPing(config.ports.redis, keys.redisPassword, REDIS_HOST), config.startTimeoutMs);

    const inngest = launch("inngest", binaries.inngest, inngestArgs(config), serverEnv(config, keys), config);
    services.push(inngest);
    await waitReady(inngest, () => httpOk(`${base}/health`), config.startTimeoutMs);

    return {
      config,
      pids: { redis: redis.child.pid!, inngest: inngest.child.pid! },
      exited: new Promise((resolve) => {
        for (const service of services) void service.exit.then((exit) => stopping || resolve(exit));
      }),
      clientEnv: () => clientEnvFor(config.host, config.ports, keys),
      stop,
    };
  } catch (error) {
    await stop({ timeoutMs: 5000 });
    throw error;
  }
}
