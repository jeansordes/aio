// Entry of the interfaces, dispatched from lib/cli.js (spec 08.02.00): `aio` alone opens the
// terminal UI; the other commands are for scripts. Every interface goes through the core (app/).
import { openAio, type Aio } from "../aio.mts";
import { dataDir as defaultDataDir } from "../paths.mts";
import { registerCwd } from "../projects/registry.mts";
import { runTui, type Keyboard, type Terminal } from "../tui/app.mts";
import { daemonCommand } from "./daemon.mts";
import { graphCommand } from "./graph.mts";
import { initCommand } from "./init.mts";
import { logsCommand } from "./logs.mts";
import { lsCommand } from "./ls.mts";
import { mcpCommand } from "./mcp.mts";
import { projectCommand } from "./project.mts";
import { replyCommand } from "./reply.mts";
import { runCommand } from "./run.mts";
import { cancelCommand, statusCommand } from "./status.mts";
import { openInBrowser, webCommand } from "./web.mts";

export type CliContext = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  dataDir: string;
  write: (line: string) => void;
  /** The application core, created on first use. */
  aio: () => Aio;
  /** For tests: terminal of the UI, browser of `web`, and how long commands wait and poll. */
  stdout?: Terminal;
  stdin?: Keyboard;
  openUrl?: (url: string, env: NodeJS.ProcessEnv) => void;
  /** For tests: where `aio mcp` reads and writes its messages. */
  mcpInput?: NodeJS.ReadableStream;
  mcpOutput?: NodeJS.WritableStream;
  /** For tests: stops a foreground `aio web`. */
  stopWeb?: Promise<void>;
  waitMs?: number;
  pollMs?: number;
};

const COMMANDS: Record<string, (args: string[], context: CliContext) => number | Promise<number>> = {
  init: initCommand,
  daemon: daemonCommand,
  run: runCommand,
  web: webCommand,
  ls: lsCommand,
  status: statusCommand,
  logs: logsCommand,
  reply: replyCommand,
  cancel: cancelCommand,
  project: projectCommand,
  graph: graphCommand,
  mcp: mcpCommand,
};

export const COMMAND_NAMES = Object.keys(COMMANDS);

export async function runV3(argv: string[], options: Partial<CliContext> = {}): Promise<number> {
  const env = options.env ?? process.env;
  const dataDir = options.dataDir ?? defaultDataDir(env);
  let aio: Aio | undefined;
  const context: CliContext = {
    aio: () => (aio ??= openAio(dataDir, env, options.waitMs === undefined ? undefined : { waitMs: options.waitMs })),
    ...options,
    env,
    dataDir,
    cwd: options.cwd ?? process.cwd(),
    write: options.write ?? console.log,
  };
  // Running aio inside a project registers it.
  registerCwd(context.cwd, context.dataDir);
  const [command, ...args] = argv;
  if (command === undefined) {
    const open = context.openUrl ?? openInBrowser;
    return runTui(context.aio(), {
      stdout: context.stdout ?? process.stdout,
      stdin: context.stdin ?? process.stdin,
      cwd: context.cwd,
      ...(context.pollMs !== undefined && { pollMs: context.pollMs }),
      openUrl: (url) => open(url, env),
    });
  }
  const run = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
  if (!run) throw new Error(`Unknown command: ${command}. Run aio --help.`);
  return run(args, context);
}
