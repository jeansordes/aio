// aio web: the web view (spec 08.03.00), a process of its own over the application core. It runs in
// the foreground until Ctrl-C; when one already runs, it is only opened.
import { spawn } from "node:child_process";
import { webHostFromEnv, webPortFromEnv } from "../web/address.mts";
import { startWebServer } from "../web/server.mts";
import { parseArgs } from "./args.mts";
import type { CliContext } from "./main.mts";

export const WEB_USAGE = `Usage: aio web [run] [--no-open]
Start the web view and open it on a run, or on the home page. It stays in the foreground until
Ctrl-C; when it already runs, it is only opened. It listens on AIO_HOST (127.0.0.1) and
AIO_PORT_WEB (8290) and has no authentication: never expose it publicly.`;

/** Started by the terminal UI: stops once no page has been open for this long. */
const BACKGROUND_IDLE_MS = 30 * 60_000;

/** Best effort: the address is printed anyway. */
export function openInBrowser(url: string, env: NodeJS.ProcessEnv): void {
  const child = spawn(process.platform === "darwin" ? "open" : "xdg-open", [url], { env, detached: true, stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
}

export async function webCommand(args: string[], context: CliContext): Promise<number> {
  const { positionals, flags, help } = parseArgs(args, WEB_USAGE, { flags: ["--no-open", "--background"] });
  if (help) return context.write(WEB_USAGE), 0;
  const [runId, ...rest] = positionals;
  if (rest.length) throw new Error(WEB_USAGE);
  const background = flags.has("--background");
  const open = (url: string) => {
    if (!flags.has("--no-open") && !background) (context.openUrl ?? openInBrowser)(url, context.env);
  };
  const aio = context.aio();
  const running = await aio.webUrl(runId);
  if (running) {
    context.write(running);
    open(running);
    return 0;
  }

  const server = await startWebServer({
    aio,
    host: webHostFromEnv(context.env),
    port: webPortFromEnv(context.env),
    cwd: context.cwd,
    env: context.env,
    ...(background && { idleMs: BACKGROUND_IDLE_MS }),
  });
  const url = runId === undefined ? server.url : `${server.url}/runs/${encodeURIComponent(runId)}`;
  context.write(background ? url : `${url}\nThe web view runs until Ctrl-C.`);
  open(url);
  await new Promise<void>((resolve) => {
    const stop = () => resolve();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    context.stopWeb?.then(stop);
    void server.idle.then(stop);
  });
  await server.close();
  return 0;
}
