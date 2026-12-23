import { existsSync } from "node:fs";
import { listProjects, removeProject } from "../projects/registry.mts";
import type { CliContext } from "./main.mts";

export const PROJECT_USAGE = "Usage: aio project ls | aio project rm <path|name>";

export function projectCommand(args: string[], { cwd, dataDir, write }: CliContext): number {
  const [command, target, ...rest] = args;
  if (command === "ls" && target === undefined) {
    const projects = listProjects(dataDir);
    if (!projects.length) write("No project registered. Run aio project ls in a directory containing .aio/.");
    const width = Math.max(0, ...projects.map((p) => p.name.length));
    for (const { name, root } of projects) write(`${name.padEnd(width)}  ${root}${existsSync(root) ? "" : "  (missing)"}`);
    return 0;
  }
  if (command === "rm" && target !== undefined && !rest.length) {
    const removed = removeProject(target, cwd, dataDir);
    if (!removed) throw new Error(`No registered project matches "${target}". See: aio project ls`);
    write(`Removed ${removed.name} (${removed.root}).`);
    return 0;
  }
  throw new Error(PROJECT_USAGE);
}
