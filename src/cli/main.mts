// v3 commands, dispatched from the v2 CLI (lib/cli.js).
import { dataDir as defaultDataDir } from "../paths.mts";
import { registerCwd } from "../projects/registry.mts";
import { daemonCommand } from "./daemon.mts";
import { projectCommand } from "./project.mts";

export type CliContext = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  dataDir: string;
  write: (line: string) => void;
};

export async function runV3(argv: string[], options: Partial<CliContext> = {}): Promise<number> {
  const env = options.env ?? process.env;
  const context: CliContext = {
    env,
    cwd: options.cwd ?? process.cwd(),
    dataDir: options.dataDir ?? defaultDataDir(env),
    write: options.write ?? console.log,
  };
  // Running aio inside a project registers it.
  registerCwd(context.cwd, context.dataDir);
  const [command, ...args] = argv;
  if (command === "daemon") return daemonCommand(args, context);
  if (command === "project") return projectCommand(args, context);
  throw new Error(`Unknown command: ${command}. Run aio --help.`);
}
