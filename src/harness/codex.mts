// Codex harness (specs 06.02.02): the Codex SDK driving the installed codex CLI with its
// ChatGPT sign-in. The CLI is started through codex-wrapper for process cleanup.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Codex, type CodexOptions, type ThreadEvent, type ThreadItem } from "@openai/codex-sdk";
import { classifyFailure, toHarnessError } from "./classify.mts";
import { createCollector } from "./collector.mts";
import { killRun, RUN_MARKER } from "./codex-reap.mts";
import { dropOptionalNulls, toStrictSchema } from "./codex-schema.mts";
import { type Harness, HarnessError, type HarnessEvent, type PermissionMode, type RunOptions } from "./contract.mts";
import { parseStructuredOutput } from "./output.mts";

export type CodexHarnessOptions = {
  /** codex CLI to run; defaults to $AIO_CODEX_BIN, ~/.local/bin/codex, then `codex` on PATH. */
  codexPath?: string;
  /** Environment of the CLI; defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** Keep OPENAI_API_KEY and CODEX_API_KEY; by default they are removed so the ChatGPT plan is used. */
  useApiKey?: boolean;
  /** Time between SIGTERM and SIGKILL when stopping. */
  killGraceMs?: number;
};

const SANDBOX = { "read-only": "read-only", edit: "workspace-write" } as const satisfies Record<PermissionMode, string>;
const API_KEYS = ["OPENAI_API_KEY", "CODEX_API_KEY"];
const MAX_OUTPUT = 8192;
// The package is compiled from .mts to .mjs.
const WRAPPER = fileURLToPath(new URL(`./codex-wrapper.${import.meta.url.endsWith(".mts") ? "mts" : "mjs"}`, import.meta.url));

const execFileAsync = promisify(execFile);
const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

export function createCodexHarness(options: CodexHarnessOptions = {}): Harness {
  const id = "codex";
  return {
    id,
    async run(run) {
      const { signal } = run;
      const runId = randomUUID();
      const graceMs = options.killGraceMs ?? 1500;
      const collector = createCollector(id, run);
      /** turn.failed and error events: what failed, according to codex itself. */
      let turnFailure: string | undefined;
      let streamError: string | undefined;
      let text = "";
      let launcherDir: string | undefined;
      let backstop: NodeJS.Timeout | undefined;
      // Should the wrapper be unable to clean up, the stream would never end.
      const onAbort = () => {
        backstop = setTimeout(() => void killRun(runId, { graceMs }).catch(() => {}), graceMs + 1000);
      };
      try {
        signal?.throwIfAborted();
        if (run.attempt) collector.emit({ type: "raw", source: id, data: { attempt: run.attempt } });
        const env = childEnv(options);
        const bin = options.codexPath ?? env.AIO_CODEX_BIN ?? defaultCodexPath();
        const config = await sessionConfig(bin, env, run);

        launcherDir = await mkdtemp(join(tmpdir(), "aio-codex-"));
        const launcher = join(launcherDir, "codex");
        await writeFile(launcher,
          `#!/bin/sh\nexec ${quote(process.execPath)} --experimental-strip-types --no-warnings=ExperimentalWarning ${quote(WRAPPER)} "$@"\n`,
          { mode: 0o700 });

        const codex = new Codex({
          codexPathOverride: launcher,
          config,
          env: {
            ...env, [RUN_MARKER]: runId, AIO_CODEX_BIN: bin, AIO_CODEX_PARENT: String(process.pid), AIO_CODEX_GRACE_MS: String(graceMs), AIO_CODEX_LAUNCHER: launcher,
          },
        });
        const model = run.model && run.model !== "default" ? run.model : undefined;
        const thread = codex.startThread({
          ...(model && { model }),
          sandboxMode: SANDBOX[run.permissionMode],
          approvalPolicy: "never",
          workingDirectory: run.cwd,
          skipGitRepoCheck: true,
        });

        signal?.throwIfAborted();
        signal?.addEventListener("abort", onAbort, { once: true });
        const { events } = await thread.runStreamed(run.prompt, {
          ...(signal && { signal }),
          ...(run.outputSchema && { outputSchema: toStrictSchema(run.outputSchema) }),
        });
        let completed = false;
        for await (const event of events) {
          if (event.type === "turn.failed") turnFailure = event.error.message;
          else if (event.type === "error") streamError = event.message; // may be transient (reconnects)
          else if (event.type === "turn.completed") completed = true;
          for (const normalized of normalize(event)) {
            if (normalized.type === "assistant_message") text = normalized.text;
            collector.emit(normalized);
          }
        }
        signal?.throwIfAborted();
        if (turnFailure !== undefined || !completed) {
          throw new Error(turnFailure ?? streamError ?? "Codex ended without completing the turn");
        }

        let output: unknown;
        if (run.outputSchema) {
          try {
            output = dropOptionalNulls(parseStructuredOutput(text, {}), run.outputSchema);
          } catch {
            // not JSON: let finish() report it
          }
        }
        return collector.finish({ output });
      } catch (error) {
        throw failure(error, turnFailure ?? streamError, signal);
      } finally {
        signal?.removeEventListener("abort", onAbort);
        clearTimeout(backstop);
        // The contract: nothing of the run is left when run() settles.
        if (launcherDir) {
          await killRun(runId, { graceMs }).catch((error) => collector.emit({ type: "error", message: String(error) }));
          await rm(launcherDir, { recursive: true, force: true });
        }
      }
    },
  };
}

function childEnv({ env = process.env, useApiKey }: CodexHarnessOptions): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] =>
    entry[1] !== undefined && (useApiKey || !API_KEYS.includes(entry[0]))));
}

function defaultCodexPath(): string {
  const local = join(homedir(), ".local", "bin", "codex");
  return existsSync(local) ? local : "codex";
}

/**
 * CLI config overrides of a session. Connectors, plugins and MCP servers of the user's config
 * are off in both modes (as with the Claude harness): the sandbox only confines commands, so
 * they could write anywhere, and nobody is there to approve them.
 */
async function sessionConfig(bin: string, env: Record<string, string>, run: RunOptions) {
  const { stdout } = await execFileAsync(bin, ["mcp", "list", "--json"], {
    env, cwd: run.cwd, timeout: 30_000, ...(run.signal && { signal: run.signal }),
  });
  const servers = JSON.parse(stdout) as { name: string }[];
  const config: NonNullable<CodexOptions["config"]> = {
    // A shared background server would run commands outside this process tree.
    features: { daemon_auto_start: false, apps: false, plugins: false },
  };
  if (servers.length) config.mcp_servers = Object.fromEntries(servers.map(({ name }) => [name, { enabled: false }]));
  return config;
}

function normalize(event: ThreadEvent): HarnessEvent[] {
  const raw = (data: unknown): HarnessEvent[] => [{ type: "raw", source: "codex", data }];
  switch (event.type) {
    case "thread.started": return raw(event);
    case "item.completed": return [normalizeItem(event.item)];
    case "turn.completed": {
      const u = event.usage;
      return [{
        type: "usage",
        usage: {
          inputTokens: u.input_tokens, // cached tokens included
          outputTokens: u.output_tokens,
          cachedInputTokens: u.cached_input_tokens,
          cacheWriteInputTokens: u.cache_write_input_tokens,
          reasoningOutputTokens: u.reasoning_output_tokens,
        },
      }];
    }
    case "turn.failed": return [{ type: "error", message: event.error.message }];
    case "error": return [{ type: "error", message: event.message }];
    default: return []; // actions are reported once, when complete
  }
}

function normalizeItem(item: ThreadItem): HarnessEvent {
  switch (item.type) {
    case "agent_message": return { type: "assistant_message", text: item.text };
    case "command_execution": return {
      type: "command_execution",
      command: item.command,
      status: item.status === "completed" ? "completed" : "failed",
      ...(typeof item.exit_code === "number" && { exitCode: item.exit_code }),
      ...(item.aggregated_output && { output: item.aggregated_output.slice(-MAX_OUTPUT) }),
    };
    case "file_change": return {
      type: "file_change",
      changes: item.changes.map(({ path, kind }) => ({ path, kind })),
      status: item.status,
    };
    case "mcp_tool_call": return { type: "tool_call", name: `mcp__${item.server}__${item.tool}`, input: item.arguments };
    case "web_search": return { type: "tool_call", name: "web_search", input: { query: item.query } };
    case "tool_call":
      // Code mode's wrappers: what they run is reported as commands and file changes.
      if (item.tool === "exec" || item.tool === "wait") return { type: "raw", source: "codex", data: item };
      return { type: "tool_call", name: item.tool };
    case "collab_tool_call": return { type: "tool_call", name: item.tool };
    case "error": return { type: "error", message: item.message };
    default: return { type: "raw", source: "codex", data: item };
  }
}

/** Classifies what codex reported; its stderr only when it reported nothing. */
function failure(error: unknown, reported: string | undefined, signal: AbortSignal | undefined): HarnessError {
  if (signal?.aborted || error instanceof HarnessError || reported === undefined) {
    return toHarnessError(error, { harness: "codex", signal });
  }
  const { classification, resetAt } = classifyFailure(reported);
  const thrown = error instanceof Error ? error.message : String(error);
  const diagnostic = (thrown === reported ? reported : `${thrown}\n${reported}`).slice(-8192);
  return new HarnessError(classification, reported, { harness: "codex", diagnostic, resetAt, cause: error });
}
