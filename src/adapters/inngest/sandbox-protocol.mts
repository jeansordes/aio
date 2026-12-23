// Messages between the daemon and the engine sandbox (spec 07.02.00).
export type SandboxConfig = { dataDir: string; socketDir: string; ports: Record<string, number> };
export type SandboxMessage =
  | { type: "pid"; pid: number }
  | { type: "spawn"; service: string; pid: number }
  | { type: "ready" }
  | { type: "failed"; message: string }
  | { type: "exited"; service: string; code: number | null; signal: string | null };

export const API_SOCKET = "api.sock";
export const GATEWAY_SOCKET = "gateway.sock";
