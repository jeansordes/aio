import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

/** XDG base directory, ignoring unset or relative values as the spec requires. */
function xdg(variable: string, fallback: string, env: NodeJS.ProcessEnv): string {
  const value = env[variable];
  return value && isAbsolute(value) ? value : join(homedir(), fallback);
}

/** Global configuration directory (shared with v2): $XDG_CONFIG_HOME/aio. */
export function configDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(xdg("XDG_CONFIG_HOME", ".config", env), "aio");
}

/** Data directory for engine state, keys and logs: $XDG_DATA_HOME/aio. */
export function dataDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.AIO_DATA_DIR && isAbsolute(env.AIO_DATA_DIR) ? env.AIO_DATA_DIR : join(xdg("XDG_DATA_HOME", ".local/share", env), "aio");
}
