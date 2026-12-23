// aio open: the engine UI on a run or on the run list (spec 06.06.00).
import { spawn } from "node:child_process";
import { connectDaemon, RunNotFoundError } from "../client/api.mts";
import { parseArgs } from "./args.mts";
import type { CliContext } from "./main.mts";

export const OPEN_USAGE = `Usage: aio open [run]
Open the web UI on a run, or on the run list, and print its address.`;

export const uiUrl = (base: string, runId?: string) => (runId ? `${base}/run?runID=${encodeURIComponent(runId)}` : `${base}/runs`);

/** Best effort: the address is printed anyway. */
function openInBrowser(url: string, env: NodeJS.ProcessEnv): void {
  const child = spawn(process.platform === "darwin" ? "open" : "xdg-open", [url], { env, detached: true, stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
}

export async function openCommand(args: string[], context: CliContext): Promise<number> {
  const { positionals, help } = parseArgs(args, OPEN_USAGE);
  if (help) return context.write(OPEN_USAGE), 0;
  const [runId, ...rest] = positionals;
  if (rest.length) throw new Error(OPEN_USAGE);
  const client = connectDaemon(context.dataDir);
  if (runId !== undefined && !(await client.getRun(runId))) throw new RunNotFoundError(runId);
  const url = uiUrl(client.url, runId);
  context.write(url);
  (context.openUrl ?? openInBrowser)(url, context.env);
  return 0;
}
