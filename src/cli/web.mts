// aio web: the visual interface, in the browser (spec 08.03). Until the aio web view ships,
// it opens the engine UI on a run or on the run list.
import { spawn } from "node:child_process";
import { parseArgs } from "./args.mts";
import type { CliContext } from "./main.mts";

export const WEB_USAGE = `Usage: aio web [run]
Open the web view on a run, or on the run list, and print its address.`;

/** Best effort: the address is printed anyway. */
export function openInBrowser(url: string, env: NodeJS.ProcessEnv): void {
  const child = spawn(process.platform === "darwin" ? "open" : "xdg-open", [url], { env, detached: true, stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
}

export async function webCommand(args: string[], context: CliContext): Promise<number> {
  const { positionals, help } = parseArgs(args, WEB_USAGE);
  if (help) return context.write(WEB_USAGE), 0;
  const [runId, ...rest] = positionals;
  if (rest.length) throw new Error(WEB_USAGE);
  const url = await context.aio().engineUrl(runId);
  context.write(url);
  (context.openUrl ?? openInBrowser)(url, context.env);
  return 0;
}
