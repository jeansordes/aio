import { accessSync, constants, statSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, join } from "node:path";
import type { EngineConfig } from "./config.mts";

export type Binaries = { redis: string; inngest: string };

const INSTALL_REDIS =
  "Install it (Debian/Ubuntu: sudo apt install redis-server; Fedora: sudo dnf install redis; " +
  "Arch: sudo pacman -S redis; macOS: brew install redis; Windows: use WSL), or set redisPath.";
const REINSTALL_AIO =
  "Reinstall aio with install scripts enabled so that inngest-cli can download its binary " +
  "(npm install -g @jeansordes/aio; with pnpm, allow the inngest-cli build script), or set inngestPath.";

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function findInPath(name: string, env: NodeJS.ProcessEnv): string | undefined {
  return (env.PATH ?? "")
    .split(delimiter)
    .filter(Boolean)
    .map((dir) => join(dir, name))
    .find(isExecutable);
}

function bundledInngest(): string | undefined {
  try {
    const manifest = createRequire(import.meta.url).resolve("inngest-cli/package.json");
    return join(dirname(manifest), "bin", process.platform === "win32" ? "inngest.exe" : "inngest");
  } catch {
    return undefined;
  }
}

export function resolveBinaries(config: EngineConfig = {}, env: NodeJS.ProcessEnv = process.env): Binaries {
  const redis = config.redisPath ?? findInPath("redis-server", env);
  if (!redis || !isExecutable(redis)) {
    const where = config.redisPath ? `at ${config.redisPath}` : "in PATH";
    throw new Error(`redis-server not found ${where}. ${INSTALL_REDIS}`);
  }
  const inngest = config.inngestPath ?? bundledInngest();
  if (!inngest || !isExecutable(inngest)) {
    throw new Error(`Inngest binary not found${inngest ? ` at ${inngest}` : ""}. ${REINSTALL_AIO}`);
  }
  return { redis, inngest };
}
