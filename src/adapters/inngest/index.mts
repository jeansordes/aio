// The Inngest engine adapter (spec 07.01.00): every engine port on a self-hosted Inngest server.
import type { EngineAdapter, EngineServices, EngineStartOptions } from "../../core/engine.mts";
import { engineClient } from "./client.mts";
import { isolationMode, namespaceSupport, startIsolated } from "./isolation.mts";
import { DEFAULT_PORTS, startEngine, type EnginePorts } from "./services/index.mts";
import { connectWorker } from "./worker.mts";

export const PORT_VARIABLES: Record<keyof EnginePorts, string> = {
  inngest: "AIO_PORT_INNGEST",
  connectGateway: "AIO_PORT_CONNECT_GATEWAY",
  connectGatewayGrpc: "AIO_PORT_CONNECT_GATEWAY_GRPC",
  connectExecutorGrpc: "AIO_PORT_CONNECT_EXECUTOR_GRPC",
  redis: "AIO_PORT_REDIS",
};

/** Keeps the ports this adapter knows. */
export function enginePorts(ports: Record<string, number> = {}): Partial<EnginePorts> {
  return Object.fromEntries(Object.entries(ports).filter(([name]) => name in DEFAULT_PORTS)) as Partial<EnginePorts>;
}

/** Without isolation: Inngest binds its gateway and gRPC ports on every interface. */
async function startDirect(options: EngineStartOptions, reason: string): Promise<EngineServices> {
  const engine = await startEngine({
    dataDir: options.dataDir,
    ...(options.host && { host: options.host }),
    ports: enginePorts(options.ports),
    ...(options.onSpawn && { onSpawn: options.onSpawn }),
  });
  const { ports } = engine.config;
  return {
    url: engine.clientEnv().INNGEST_BASE_URL!,
    pids: [
      { service: "redis", pid: engine.pids.redis },
      { service: "inngest", pid: engine.pids.inngest },
    ],
    isolation: { mode: "none", reason, exposedPorts: [ports.connectGateway, ports.connectGatewayGrpc, ports.connectExecutorGrpc] },
    exited: engine.exited,
    workerEnv: () => engine.clientEnv(),
    stop: (stopOptions) => engine.stop(stopOptions),
  };
}

export const inngestEngine: EngineAdapter = {
  name: "inngest",
  defaultPorts: { ...DEFAULT_PORTS },
  portVariables: PORT_VARIABLES,
  async start(options) {
    const mode = isolationMode(options.env ?? process.env);
    if (mode === "off") return startDirect(options, "AIO_ENGINE_ISOLATION=off");
    const support = namespaceSupport(options.env ?? process.env);
    if (support.ok) return startIsolated(options, support.bwrap);
    if (mode === "required") throw new Error(`AIO_ENGINE_ISOLATION=required, but ${support.reason}.`);
    return startDirect(options, support.reason);
  },
  client: engineClient,
  connectWorker,
};
