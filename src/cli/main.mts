// v3 commands, dispatched from the v2 CLI (lib/cli.js).
import { dataDir as defaultDataDir } from "../paths.mts";
import { registerCwd } from "../projects/registry.mts";
import { daemonCommand } from "./daemon.mts";
import { graphCommand } from "./graph.mts";
import { initCommand } from "./init.mts";
import { logsCommand } from "./logs.mts";
import { lsCommand } from "./ls.mts";
import { openCommand } from "./open.mts";
import { projectCommand } from "./project.mts";
import { answerCommand, approveCommand, rejectCommand } from "./reply.mts";
import { runCommand } from "./run.mts";
import { cancelCommand, statusCommand } from "./status.mts";
import { watchCommand, type Keyboard, type Terminal } from "./watch.mts";

export type CliContext = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  dataDir: string;
  write: (line: string) => void;
  /** For tests: terminal of `watch`, browser of `open`, and how long commands wait and poll. */
  stdout?: Terminal;
  stdin?: Keyboard;
  openUrl?: (url: string, env: NodeJS.ProcessEnv) => void;
  waitMs?: number;
  pollMs?: number;
};

const COMMANDS: Record<string, (args: string[], context: CliContext) => number | Promise<number>> = {
  init: initCommand,
  daemon: daemonCommand,
  project: projectCommand,
  run: runCommand,
  ls: lsCommand,
  status: statusCommand,
  logs: logsCommand,
  watch: watchCommand,
  cancel: cancelCommand,
  approve: approveCommand,
  reject: rejectCommand,
  answer: answerCommand,
  open: openCommand,
  graph: graphCommand,
};

export async function runV3(argv: string[], options: Partial<CliContext> = {}): Promise<number> {
  const env = options.env ?? process.env;
  const context: CliContext = {
    ...options,
    env,
    cwd: options.cwd ?? process.cwd(),
    dataDir: options.dataDir ?? defaultDataDir(env),
    write: options.write ?? console.log,
  };
  // Running aio inside a project registers it.
  registerCwd(context.cwd, context.dataDir);
  const [command, ...args] = argv;
  const run = command !== undefined && Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
  if (!run) throw new Error(`Unknown command: ${command}. Run aio --help.`);
  return run(args, context);
}
