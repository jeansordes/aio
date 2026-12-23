// Runs inside the private network namespace (spec 07.02.00): starts Redis and Inngest on the
// namespace loopback, then relays the API and the gateway to Unix sockets the daemon can reach.
// Reports to the daemon with one JSON object per stdout line.
import { join } from "node:path";
import { startEngine } from "./services/engine.mts";
import { API_SOCKET, GATEWAY_SOCKET, type SandboxConfig, type SandboxMessage } from "./sandbox-protocol.mts";
import { relay, type Relay } from "./services/net.mts";


const say = (message: SandboxMessage) => process.stdout.write(`${JSON.stringify(message)}\n`);

const config = JSON.parse(process.env.AIO_SANDBOX_CONFIG ?? "{}") as SandboxConfig;
say({ type: "pid", pid: process.pid });

let stopping = false;
let engine: Awaited<ReturnType<typeof startEngine>> | undefined;
const relays: Relay[] = [];

async function stop(code: number) {
  if (stopping) return;
  stopping = true;
  await Promise.all(relays.map((r) => r.close()));
  await engine?.stop({ timeoutMs: Number(process.env.AIO_SANDBOX_STOP_MS) || 10_000 });
  process.exit(code);
}

process.on("SIGTERM", () => void stop(0));
process.on("SIGINT", () => void stop(0));

try {
  engine = await startEngine({
    dataDir: config.dataDir,
    host: "127.0.0.1",
    ports: config.ports,
    onSpawn: (service, pid) => say({ type: "spawn", service, pid }),
  });
  const { ports } = engine.config;
  relays.push(
    await relay({ path: join(config.socketDir, API_SOCKET) }, { host: "127.0.0.1", port: ports.inngest }),
    await relay({ path: join(config.socketDir, GATEWAY_SOCKET) }, { host: "127.0.0.1", port: ports.connectGateway }),
  );
  say({ type: "ready" });
  const exit = await engine.exited;
  if (!stopping) {
    say({ type: "exited", service: exit.service, code: exit.code, signal: exit.signal });
    await stop(1);
  }
} catch (error) {
  say({ type: "failed", message: error instanceof Error ? error.message : String(error) });
  process.exit(1);
}
