// aio run: check the input, send the trigger event, print the run ID.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connectDaemon } from "../client/api.mts";
import { readState } from "../daemon/state.mts";
import { runEvent } from "../events.mts";
import { findProjectRoot, listProjects, type Project } from "../projects/registry.mts";
import { sibling } from "../runtime.mts";
import { workflowDir } from "../worker/load.mts";
import { parseArgs } from "./args.mts";
import type { CliContext } from "./main.mts";
import type { ValidateReply, ValidateRequest } from "./validate-entry.mts";

export const RUN_USAGE = `Usage: aio run <workflow> [json] | aio run <workflow> --input <file|->
Start a workflow and print the run ID. <workflow> is <id> in the current project, or
<project>/<id>. The input is a JSON object (default {}), checked against the workflow schema.`;

function readInput(json: string | undefined, file: string | undefined, cwd: string): unknown {
  if (json !== undefined && file !== undefined) throw new Error(`Give the input as JSON or with --input, not both.\n${RUN_USAGE}`);
  const text = file === undefined ? (json ?? "{}") : readFileSync(file === "-" ? 0 : resolve(cwd, file), "utf8");
  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch (error) {
    throw new Error(`The input is not valid JSON: ${(error as Error).message}`);
  }
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw new Error("The input must be a JSON object.");
  return input;
}

function resolveWorkflow(name: string, cwd: string, dataDir: string): { project: Project; id: string } {
  const slash = name.indexOf("/");
  const projects = listProjects(dataDir);
  let project: Project | undefined;
  if (slash >= 0) project = projects.find((p) => p.name === name.slice(0, slash));
  else {
    const root = findProjectRoot(cwd);
    project = projects.find((p) => p.root === root);
    if (!project) throw new Error(`Not inside a project: use <project>/<id>. See: aio ls`);
  }
  if (!project) throw new Error(`No registered project named "${name.slice(0, slash)}". See: aio project ls`);
  const id = name.slice(slash + 1);
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`Invalid workflow ID "${id}".`);
  if (!existsSync(workflowDir(project.root))) throw new Error(`No workflow in ${project.root}/.aio/workflows.`);
  return { project, id };
}

/** Waits a little for the worker: a new or edited workflow takes a few seconds to load. */
async function waitForWorkflow(dataDir: string, project: Project, id: string, timeoutMs: number): Promise<void> {
  const wanted = `${project.name}/${id}`;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const worker = readState(dataDir)?.worker;
    if (worker?.workflows.some((w) => w.id === wanted)) return;
    if (Date.now() > deadline) {
      const known = worker?.workflows.filter((w) => w.project === project.name).map((w) => w.id) ?? [];
      const errors = worker?.errors.filter((e) => e.project === project.name).map((e) => `  ${e.file}: ${e.message}`) ?? [];
      throw new Error(
        [
          `The worker has no workflow "${wanted}". Loaded for this project: ${known.join(", ") || "none"}.`,
          ...(errors.length ? ["Files that failed to load:", ...errors] : []),
        ].join("\n"),
      );
    }
    await sleep(250);
  }
}

export function validateInput(request: ValidateRequest, env: NodeJS.ProcessEnv, timeoutMs = 30_000): Promise<void> {
  const entry = fileURLToPath(sibling(import.meta.url, "validate-entry"));
  const clean = Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith("INNGEST_")));
  // What the workflow files print goes to stderr: stdout holds the run ID only.
  // Always passed: the child imports TypeScript workflow files, and this process may hold the flag already.
  const flags = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"];
  const child = spawn(process.execPath, [...flags, entry], { env: clean, stdio: ["ignore", 2, 2, "ipc"] });
  return new Promise((done, fail) => {
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    let reply: ValidateReply | undefined;
    child.on("message", (message) => (reply = message as ValidateReply));
    child.on("error", fail);
    child.on("close", (code) => {
      clearTimeout(timer);
      if (reply?.valid) done();
      else fail(new Error(reply?.message ?? `Could not check the input: the workflow did not load (${code ?? "timeout"}).`));
    });
    child.send(request);
  });
}

export async function runCommand(args: string[], context: CliContext): Promise<number> {
  const { cwd, env, dataDir, write } = context;
  const { positionals, values, help } = parseArgs(args, RUN_USAGE, { values: ["--input"] });
  if (help) return write(RUN_USAGE), 0;
  const [name, json, ...rest] = positionals;
  if (!name || rest.length) throw new Error(RUN_USAGE);
  const input = readInput(json, values.get("--input"), cwd);
  const client = connectDaemon(dataDir);
  const { project, id } = resolveWorkflow(name, cwd, dataDir);
  await waitForWorkflow(dataDir, project, id, context.waitMs ?? 10_000);
  const event = runEvent(project.name, id);
  await validateInput({ project, event, input, dataDir }, env);

  const eventId = await client.send(event, input);
  const deadline = Date.now() + 3 * (context.waitMs ?? 10_000);
  for (;;) {
    const [runId] = await client.eventRunIds(eventId);
    if (runId) return write(runId), 0;
    if (Date.now() > deadline) {
      throw new Error(`Event ${eventId} was sent but no run has started yet. See: aio ls and aio daemon status`);
    }
    await sleep(200);
  }
}
