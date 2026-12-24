// Where the web view listens (spec 08.03.00): next to the engine UI, on AIO_HOST.
export const DEFAULT_WEB_PORT = 8290;

export function webPortFromEnv(env: NodeJS.ProcessEnv): number {
  const value = env.AIO_PORT_WEB;
  if (value === undefined || value === "") return DEFAULT_WEB_PORT;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`AIO_PORT_WEB must be a port number, got "${value}".`);
  return port;
}

export const webHostFromEnv = (env: NodeJS.ProcessEnv): string => env.AIO_HOST || "127.0.0.1";

/** Address to open: a server listening on every interface is reached through loopback. */
export function webBaseUrl(host: string, port: number): string {
  const shown = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  return `http://${shown.includes(":") ? `[${shown}]` : shown}:${port}`;
}
