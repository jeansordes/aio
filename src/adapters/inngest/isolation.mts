// Engine isolation (specs 07.02.00, 07.02.01). Inngest always binds its gateway and gRPC ports on
// every interface; inside a network namespace that has only its own loopback, nothing is reachable
// from outside but what the daemon relays: the API and the gateway, on the host address.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { EngineServices, EngineStartOptions, ServiceExit } from "../../core/engine.mts";
import { nodeFlags, sibling } from "../../runtime.mts";
import { API_SOCKET, GATEWAY_SOCKET, type SandboxConfig, type SandboxMessage } from "./sandbox-protocol.mts";
import { resolveConfig } from "./services/config.mts";
import { clientEnvFor, httpOk } from "./services/engine.mts";
import { ensureKeys, privateDir } from "./services/keys.mts";
import { portIsFree, relay, type Relay } from "./services/net.mts";

export type IsolationMode = "auto" | "required" | "off";

export function isolationMode(env: NodeJS.ProcessEnv): IsolationMode {
  const value = env.AIO_ENGINE_ISOLATION || "auto";
  if (value === "auto" || value === "required" || value === "off") return value;
  throw new Error(`AIO_ENGINE_ISOLATION must be auto, required or off, got "${value}".`);
}

export type Support = { ok: true; bwrap: string } | { ok: false; reason: string };

/** Whether bubblewrap can create an unprivileged network namespace here. */
export function namespaceSupport(env: NodeJS.ProcessEnv = process.env, platform = process.platform): Support {
  if (platform !== "linux") return { ok: false, reason: `no network namespace on ${platform}` };
  const bwrap = env.AIO_BWRAP_PATH || "bwrap";
  const probe = spawnSync(bwrap, ["--unshare-net", "--dev-bind", "/", "/", "true"], { stdio: "ignore", timeout: 10_000, env });
  if (probe.error) return { ok: false, reason: "bubblewrap (bwrap) is not installed" };
  if (probe.status !== 0) return { ok: false, reason: "bubblewrap cannot create a network namespace (unprivileged user namespaces disabled?)" };
  return { ok: true, bwrap };
}

/** A child Node does not inherit the flags of this process: the sources need them explicitly. */
const entryFlags = (entry: string) =>
  entry.endsWith(".mts") ? ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"] : nodeFlags();

/** Unix socket paths are limited to about 100 bytes. */
const MAX_SOCKET_PATH = 100;

export async function startIsolated(options: EngineStartOptions, bwrap: string): Promise<EngineServices> {
  const config = resolveConfig({ dataDir: options.dataDir, ...(options.host && { host: options.host }), ports: options.ports as any });
  const { dataDir, host, ports } = config;
  const keys = ensureKeys(dataDir);
  for (const name of ["redis", "inngest", "logs"]) privateDir(join(dataDir, name));
  const socketDir = privateDir(join(dataDir, "sockets"));
  if (join(socketDir, GATEWAY_SOCKET).length > MAX_SOCKET_PATH) {
    throw new Error(`The data directory path is too long for Unix sockets (${socketDir}). Set a shorter AIO_DATA_DIR.`);
  }
  // Only these two are bound on the host; every other port stays inside the namespace.
  for (const [name, port] of [["inngest", ports.inngest], ["connectGateway", ports.connectGateway]] as const) {
    if (!(await portIsFree(port, host))) {
      throw new Error(`Port ${port} (${name}) is already in use. Stop the process using it or configure another port.`);
    }
  }

  const sandboxConfig: SandboxConfig = { dataDir, socketDir, ports };
  const entry = fileURLToPath(sibling(import.meta.url, "sandbox-entry"));
  const log = openSync(join(dataDir, "logs", "sandbox.log"), "a", 0o600);
  let child: ChildProcess;
  try {
    child = spawn(
      bwrap,
      ["--unshare-net", "--die-with-parent", "--dev-bind", "/", "/", "--", process.execPath, ...entryFlags(entry), entry],
      {
        env: { ...(options.env ?? process.env), AIO_SANDBOX_CONFIG: JSON.stringify(sandboxConfig) },
        stdio: ["ignore", "pipe", log],
        // Own process group: a Ctrl-C reaches the daemon only, which stops the services in order.
        detached: true,
      },
    );
  } finally {
    closeSync(log);
  }
  if (child.pid !== undefined) options.onSpawn?.("sandbox", child.pid);

  const pids: { service: string; pid: number }[] = child.pid === undefined ? [] : [{ service: "sandbox", pid: child.pid }];
  let inner: number | undefined;
  let stopping: Promise<void> | undefined;
  let resolveExit!: (exit: ServiceExit) => void;
  const exited = new Promise<ServiceExit>((resolve) => (resolveExit = resolve));
  let lastFailure: string | undefined;
  let ready!: () => void;
  let failed!: (error: Error) => void;
  const started = new Promise<void>((resolve, reject) => ((ready = resolve), (failed = reject)));

  createInterface({ input: child.stdout! }).on("line", (line) => {
    let message: SandboxMessage;
    try {
      message = JSON.parse(line) as SandboxMessage;
    } catch {
      return;
    }
    if (message.type === "pid") inner = message.pid;
    else if (message.type === "spawn") {
      pids.push({ service: message.service, pid: message.pid });
      options.onSpawn?.(message.service, message.pid);
    } else if (message.type === "ready") ready();
    else if (message.type === "failed") lastFailure = message.message;
    else if (message.type === "exited") lastFailure = `${message.service} exited with ${message.signal ?? `code ${message.code}`}`;
  });
  child.once("error", (error) => failed(error));
  child.once("exit", (code, signal) => {
    failed(new Error(`The engine sandbox exited during startup (log: ${join(dataDir, "logs", "sandbox.log")})${lastFailure ? `\n${lastFailure}` : ""}`));
    if (!stopping) resolveExit({ service: "sandbox", code, signal });
  });

  const relays: Relay[] = [];
  const stop = ({ timeoutMs = 10_000 } = {}) =>
    (stopping ??= (async () => {
      await Promise.all(relays.map((r) => r.close()));
      if (child.exitCode !== null || child.signalCode !== null) return;
      const done = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      // The sandbox stops Inngest then Redis itself; bwrap exits with it.
      try {
        process.kill(inner ?? child.pid!, "SIGTERM");
      } catch {
        // Already gone.
      }
      // Each service gets timeoutMs: Inngest, then Redis, then a margin.
      const timer = setTimeout(() => {
        for (const { pid } of pids.toReversed()) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Already gone.
          }
        }
      }, 2 * timeoutMs + 5000);
      await done;
      clearTimeout(timer);
    })());

  const timeoutMs = config.startTimeoutMs * 2;
  try {
    await Promise.race([
      started,
      new Promise((_, reject) => setTimeout(() => reject(new Error(`The engine sandbox was not ready after ${timeoutMs} ms.`)), timeoutMs).unref()),
    ]);
    relays.push(
      await relay({ host, port: ports.inngest }, { path: join(socketDir, API_SOCKET) }),
      await relay({ host, port: ports.connectGateway }, { path: join(socketDir, GATEWAY_SOCKET) }),
    );
    const env = clientEnvFor(host, ports, keys);
    if (!(await httpOk(`${env.INNGEST_BASE_URL}/health`))) throw new Error("The engine API is not reachable through the relay.");
    return {
      url: env.INNGEST_BASE_URL!,
      pids,
      isolation: { mode: "namespace", exposedPorts: [] },
      exited,
      workerEnv: () => env,
      stop,
    };
  } catch (error) {
    await stop({ timeoutMs: 5000 });
    throw error;
  }
}
