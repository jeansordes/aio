// aio run: check the input, start the workflow, print the run ID.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "./args.mts";
import type { CliContext } from "./main.mts";

export const RUN_USAGE = `Usage: aio run <workflow> [json] | aio run <workflow> --input <file|->
Start a workflow and print the run ID. <workflow> is <id> in the current project, or
<project>/<id>. The input is a JSON object (default {}), checked against the workflow schema.`;

/** A JSON object, from text. */
export function parseInput(text: string): Record<string, unknown> {
  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch (error) {
    throw new Error(`The input is not valid JSON: ${(error as Error).message}`);
  }
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw new Error("The input must be a JSON object.");
  return input as Record<string, unknown>;
}

function readInput(json: string | undefined, file: string | undefined, cwd: string): unknown {
  if (json !== undefined && file !== undefined) throw new Error(`Give the input as JSON or with --input, not both.\n${RUN_USAGE}`);
  return parseInput(file === undefined ? (json ?? "{}") : readFileSync(file === "-" ? 0 : resolve(cwd, file), "utf8"));
}

export async function runCommand(args: string[], { aio, cwd, write }: CliContext): Promise<number> {
  const { positionals, values, help } = parseArgs(args, RUN_USAGE, { values: ["--input"] });
  if (help) return write(RUN_USAGE), 0;
  const [name, json, ...rest] = positionals;
  if (!name || rest.length) throw new Error(RUN_USAGE);
  const input = readInput(json, values.get("--input"), cwd);
  write(await aio().start(name, input, { cwd }));
  return 0;
}
