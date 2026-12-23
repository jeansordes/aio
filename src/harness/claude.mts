// Claude Code harness (specs 06.02.01): Claude Agent SDK driving the installed `claude` executable
// with its subscription sign-in. No API key is used: it is removed from the child environment.
//
// Permissions:
// - "edit": file edits are accepted (acceptEdits) and Bash is pre-approved, because actions have to
//   run tests. Bash is NOT sandboxed: it can do whatever the user's shell can, inside or outside cwd.
//   User, project and local settings apply (CLAUDE.md, hooks, deny rules). Other tools that would
//   need a prompt are denied, since nobody can answer it.
// - "read-only": only Read, Glob and Grep exist. Enforced by `tools` (built-in allowlist),
//   `disallowedTools`, a deny-by-default `canUseTool`, no settings (so no allow rules, hooks or
//   plugins can re-enable anything, and no CLAUDE.md either) and no MCP servers.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { query, type Options, type SDKMessage, type SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import { classifyFailure, toHarnessError } from "./classify.mts";
import { createCollector } from "./collector.mts";
import {
  HarnessError, type FailureClassification, type Harness, type HarnessEvent, type RunOptions, type TokenUsage,
} from "./contract.mts";
import { stopProcessGroup } from "./process.mts";

export type ClaudeQuery = (params: { prompt: string; options: Options }) => AsyncIterable<SDKMessage> & { close?: () => void };

export type ClaudeHarnessOptions = {
  /** Path to the `claude` executable; looked up on PATH by default. */
  executable?: string;
  /** Base environment of the child; defaults to process.env. API keys are removed from it. */
  env?: NodeJS.ProcessEnv;
  maxTurns?: number;
  /** Replaces the SDK's query(), for tests. */
  query?: ClaudeQuery;
};

const HARNESS = "claude";

export const CLAUDE_READ_ONLY_TOOLS: readonly string[] = ["Read", "Glob", "Grep"];

/** Redundant with the `tools` allowlist on purpose: a second lock on everything that writes or runs. */
export const CLAUDE_READ_ONLY_DISALLOWED: readonly string[] = [
  "Write", "Edit", "MultiEdit", "NotebookEdit", "Bash", "PowerShell", "Monitor", "Agent", "Task", "Workflow",
  "Skill", "EnterWorktree", "ExitWorktree", "CronCreate", "CronDelete", "RemoteTrigger", "ScheduleWakeup",
  "Artifact", "PushNotification", "TaskStop",
];

/** Tools that wait for a human, which would stall or derail an unattended run. */
const INTERACTIVE_TOOLS = ["AskUserQuestion", "EnterPlanMode", "ExitPlanMode", "ScheduleWakeup", "CronCreate", "RemoteTrigger"];

/** Added by the CLI for `outputFormat`: it only returns the answer. */
const OUTPUT_TOOL = "StructuredOutput";
const FILE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

/** API credentials, and what an enclosing Claude Code session would leak into the child. */
const STRIPPED_ENV = [
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN",
  "CLAUDECODE", "CLAUDE_PID", "CLAUDE_EFFORT", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_SESSION_ATTENDED", "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_CODE_TASK_LIST_ID", "CLAUDE_CODE_CHILD_NOTES_DIR",
];

/** How long a finished CLI may take to exit by itself before its group is stopped. */
const EXIT_WAIT_MS = 5000;

export function claudeChildEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const key of STRIPPED_ENV) delete env[key];
  // Background commands would outlive the step that started them.
  env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = "1";
  return env;
}

export function claudePermissionOptions(mode: RunOptions["permissionMode"]): Partial<Options> {
  if (mode === "edit") {
    return {
      permissionMode: "acceptEdits",
      allowedTools: ["Bash", "Read", "Glob", "Grep", "Write", "Edit", "NotebookEdit"],
      disallowedTools: [...INTERACTIVE_TOOLS],
    };
  }
  // Fail closed: any mode other than "edit" is read-only.
  return {
    permissionMode: "default",
    tools: [...CLAUDE_READ_ONLY_TOOLS],
    disallowedTools: [...CLAUDE_READ_ONLY_DISALLOWED, ...INTERACTIVE_TOOLS],
    settingSources: [],
    skills: [],
    canUseTool: async (toolName) =>
      CLAUDE_READ_ONLY_TOOLS.includes(toolName) || toolName === OUTPUT_TOOL
        ? { behavior: "allow" }
        : { behavior: "deny", message: `${toolName} is not allowed in read-only mode` },
  };
}

export function createClaudeHarness(harnessOptions: ClaudeHarnessOptions = {}): Harness {
  const runQuery: ClaudeQuery = harnessOptions.query ?? query;
  return {
    id: HARNESS,
    async run(options) {
      const { signal } = options;
      const abortController = new AbortController();
      let child: ChildProcess | undefined;
      let descendants: number[] = [];
      let stderr = "";
      let stream: ReturnType<ClaudeQuery> | undefined;
      let closed = false;
      // Snapshot before the CLI is told to stop: its shells have their own process groups and
      // can no longer be found once it has exited.
      const interrupt = () => {
        if (child) descendants = descendantGroups(child);
        abortController.abort();
      };
      let onAbort: (() => void) | undefined;
      const state: RunState = { pending: new Map() };
      let collector: ReturnType<typeof createCollector> | undefined;
      const emit = (event: HarnessEvent) => {
        if (!closed) collector!.emit(event);
      };

      try {
        signal?.throwIfAborted();
        collector = createCollector(HARNESS, options);
        const executable = harnessOptions.executable ?? findExecutable("claude", harnessOptions.env ?? process.env);
        const queryOptions: Options = {
          cwd: options.cwd,
          model: options.model,
          pathToClaudeCodeExecutable: executable,
          env: claudeChildEnv(harnessOptions.env),
          abortController,
          systemPrompt: { type: "preset", preset: "claude_code" },
          strictMcpConfig: true,
          ...claudePermissionOptions(options.permissionMode),
          ...(harnessOptions.maxTurns === undefined ? {} : { maxTurns: harnessOptions.maxTurns }),
          ...(options.outputSchema ? { outputFormat: { type: "json_schema", schema: options.outputSchema } } : {}),
          spawnClaudeCodeProcess: ({ command, args, cwd, env }: SpawnOptions) => {
            const spawned = spawn(command, args, { cwd, env, detached: process.platform !== "win32", stdio: ["pipe", "pipe", "pipe"] });
            spawned.stderr.setEncoding("utf8").on("data", (data: string) => {
              stderr = (stderr + data).slice(-4096);
            });
            child = spawned;
            return spawned;
          },
        };

        const aborted = new Promise<never>((_, reject) => {
          onAbort = () => {
            interrupt();
            reject(new HarnessError("cancelled", "Harness run cancelled", { harness: HARNESS }));
          };
          signal?.addEventListener("abort", onAbort, { once: true });
        });

        if (options.attempt) emit({ type: "raw", source: HARNESS, data: { attempt: options.attempt } });
        stream = runQuery({ prompt: options.prompt, options: queryOptions });
        const messages = stream;
        const consume = async () => {
          try {
            for await (const message of messages) {
              if (closed) break;
              handleMessage(message, state, emit);
              if (state.fatal) break;
            }
          } catch (error) {
            // The SDK also throws after an error result: the result says more.
            if (!state.fatal && !state.result?.failure) throw error;
          }
        };
        await Promise.race([consume(), aborted]);
        signal?.throwIfAborted();

        const failure = state.fatal ?? state.result?.failure;
        if (failure) throw failureError(failure, state, stderr);
        if (!state.result) {
          throw toHarnessError(new Error("Claude Code ended without a result"), {
            harness: HARNESS, code: state.code, resetAt: state.resetAt, diagnostic: stderr,
          });
        }
        flushPending(state, emit);
        const { text, output } = state.result;
        return collector.finish({ text: text || (output === undefined ? undefined : JSON.stringify(output)), output });
      } catch (error) {
        if (collector && !signal?.aborted) flushPending(state, emit);
        const harnessError = toHarnessError(error, {
          harness: HARNESS, signal, code: state.code, resetAt: state.resetAt, diagnostic: stderr,
        });
        if (child && !exited(child)) interrupt();
        throw harnessError;
      } finally {
        closed = true;
        if (onAbort) signal?.removeEventListener("abort", onAbort);
        // After a success the CLI gets a moment to save its session; otherwise stop it now.
        if (child && !abortController.signal.aborted) await waitForExit(child, EXIT_WAIT_MS);
        if (child && !exited(child) && !descendants.length) descendants = descendantGroups(child);
        stream?.close?.();
        if (child) await stopTree(child, descendants);
      }
    },
  };
}

type Failure = { message: string; diagnostic: string; code?: string; classification?: FailureClassification };

type RunState = {
  /** Tool calls still waiting for their result, by tool_use id. */
  pending: Map<string, { name: string; input: Record<string, unknown> }>;
  /** Last SDK error code and usage-limit reset seen. */
  code?: string;
  resetAt?: Date;
  limit?: string;
  apiError?: string;
  /** Set when the run must stop without waiting for a result. */
  fatal?: Failure;
  result?: { text?: string; output?: unknown; failure?: Failure };
};

function handleMessage(message: SDKMessage, state: RunState, emit: (event: HarnessEvent) => void): void {
  // Messages are read defensively: the CLI is installed separately and may be newer than the SDK.
  const msg = message as any;
  if (msg.type === "assistant") {
    const blocks: any[] = Array.isArray(msg.message?.content) ? msg.message.content : [];
    if (msg.error) {
      // The text of an errored message is the CLI's error notice, not model prose.
      const text = blocks.filter((b) => b.type === "text").map((b) => b.text).join("\n");
      state.code = msg.error;
      state.apiError = text;
      emit({ type: "error", message: text ? `${msg.error}: ${text}` : String(msg.error) });
      return;
    }
    for (const block of blocks) {
      if (block.type === "text" && block.text && !msg.parent_tool_use_id) {
        emit({ type: "assistant_message", text: block.text });
      } else if (block.type === "tool_use" && block.name !== OUTPUT_TOOL) {
        const input = (block.input ?? {}) as Record<string, unknown>;
        // Commands and patches are reported once their outcome is known.
        if (block.name === "Bash" || FILE_TOOLS.has(block.name)) state.pending.set(block.id, { name: block.name, input });
        else emit({ type: "tool_call", name: block.name, input });
      }
    }
    return;
  }
  if (msg.type === "user") {
    const content: any[] = Array.isArray(msg.message?.content) ? msg.message.content : [];
    for (const block of content) {
      if (block.type !== "tool_result") continue;
      const call = state.pending.get(block.tool_use_id);
      if (!call) continue;
      state.pending.delete(block.tool_use_id);
      emit(actionEvent(call, !block.is_error, block.content, msg.tool_use_result));
    }
    return;
  }

  emit({ type: "raw", source: HARNESS, data: msg });

  if (msg.type === "rate_limit_event") {
    const info = msg.rate_limit_info ?? {};
    if (info.status === "rejected") {
      state.limit = `usage limit reached (${info.rateLimitType ?? "unknown"})`;
      if (info.resetsAt) state.resetAt = new Date(info.resetsAt * 1000);
    } else {
      state.limit = undefined;
      state.resetAt = undefined;
    }
  } else if (msg.type === "system" && msg.subtype === "api_retry") {
    const reason = `API request failed (${msg.error}${msg.error_status ? `, HTTP ${msg.error_status}` : ""})`;
    emit({ type: "error", message: `${reason}, retrying` });
    if (msg.usage_limit) {
      // The CLI would wait up to hours for the reset: fail now so that fallback can act.
      if (msg.usage_limit.resets_at) state.resetAt = new Date(msg.usage_limit.resets_at * 1000);
      state.fatal = {
        message: "Claude Code usage limit reached",
        diagnostic: `${reason}: usage limit reached (${msg.usage_limit.rate_limit_type ?? "unknown"})`,
        classification: "quota",
      };
    }
  } else if (msg.type === "result") {
    handleResult(msg, state, emit);
  }
}

function handleResult(msg: any, state: RunState, emit: (event: HarnessEvent) => void): void {
  const usage = resultUsage(msg);
  if (usage) emit({ type: "usage", usage });
  if (msg.subtype === "success" && !msg.is_error) {
    state.result = { text: msg.result, output: msg.structured_output };
    return;
  }
  const errors: string[] = msg.subtype === "success" ? [msg.result] : (msg.errors ?? []);
  const code = state.code ?? statusCode(msg.api_error_status);
  const diagnostic = [`Claude Code result: ${msg.subtype}`, ...errors, state.apiError, state.limit]
    .filter(Boolean).join("\n");
  const failure: Failure = { message: errors.filter(Boolean)[0] ?? `Claude Code failed: ${msg.subtype}`, diagnostic, code };
  if (msg.subtype === "error_max_turns") {
    failure.message = `Claude Code reached the maximum number of turns (${msg.num_turns})`;
    failure.classification = "unknown";
  } else if (msg.subtype === "error_max_budget_usd") {
    failure.message = "Claude Code reached its budget limit";
    failure.classification = "unknown";
  } else if (msg.subtype === "error_max_structured_output_retries") {
    failure.message = "Claude Code could not produce output matching the schema";
    failure.classification = "invalid_output";
  }
  state.result = { failure };
  emit({ type: "error", message: failure.message });
}

function failureError(failure: Failure, state: RunState, stderr: string): HarnessError {
  const diagnostic = `${failure.diagnostic}${stderr ? `\n${stderr}` : ""}`.slice(-8192);
  const found = classifyFailure(diagnostic, { code: failure.code, resetAt: state.resetAt });
  const classification = failure.classification ?? found.classification;
  const limited = classification === "quota" || classification === "rate_limit";
  return new HarnessError(classification, failure.message, {
    harness: HARNESS, diagnostic, resetAt: limited ? (state.resetAt ?? found.resetAt) : undefined,
  });
}

const statusCode = (status: unknown): string | undefined =>
  status === 401 ? "authentication_failed" : status === 429 ? "rate_limit" : undefined;

/** `modelUsage` covers subagents and internal calls; `usage` is the main loop only. */
function resultUsage(msg: any): TokenUsage | undefined {
  let rows: any[] = Object.values(msg.modelUsage ?? {});
  if (!rows.length && msg.usage) {
    rows = [{
      inputTokens: msg.usage.input_tokens, outputTokens: msg.usage.output_tokens,
      cacheReadInputTokens: msg.usage.cache_read_input_tokens,
      cacheCreationInputTokens: msg.usage.cache_creation_input_tokens,
    }];
  }
  if (!rows.length) return undefined;
  const sum = (key: string) => rows.reduce((total, row) => total + (Number(row[key]) || 0), 0);
  const cached = sum("cacheReadInputTokens");
  const written = sum("cacheCreationInputTokens");
  return {
    inputTokens: sum("inputTokens") + cached + written,
    outputTokens: sum("outputTokens"),
    cachedInputTokens: cached,
    cacheWriteInputTokens: written,
  };
}

function actionEvent(
  call: { name: string; input: Record<string, unknown> },
  ok: boolean,
  content?: unknown,
  details?: any,
): HarnessEvent {
  const status = ok ? "completed" : "failed";
  if (call.name === "Bash") {
    const text = typeof content === "string"
      ? content
      : Array.isArray(content) ? content.map((c: any) => c.text ?? "").join("") : "";
    const exit = /^Exit code (\d+)/.exec(text);
    const event: HarnessEvent = { type: "command_execution", command: String(call.input.command ?? ""), status };
    if (exit) event.exitCode = Number(exit[1]);
    if (text) event.output = text.slice(-4000);
    return event;
  }
  const path = String(call.input.file_path ?? call.input.notebook_path ?? "");
  const kind = call.name === "Write" && details?.type === "create" ? "add" : "update";
  return { type: "file_change", changes: [{ path, kind }], status };
}

/** Actions whose result never came count as failed: they may have partly happened. */
function flushPending(state: RunState, emit: (event: HarnessEvent) => void): void {
  for (const call of state.pending.values()) emit(actionEvent(call, false));
  state.pending.clear();
}

function findExecutable(name: string, env: NodeJS.ProcessEnv): string {
  for (const directory of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
    const path = join(directory, process.platform === "win32" ? `${name}.exe` : name);
    try {
      accessSync(path, constants.X_OK);
      if (statSync(path).isFile()) return path;
    } catch {
      // not here
    }
  }
  throw new HarnessError("unknown", `The "${name}" executable was not found on PATH`, { harness: HARNESS });
}

const exited = (child: ChildProcess) => child.pid === undefined || child.exitCode !== null || child.signalCode !== null;

async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (exited(child)) return;
  const timer = new AbortController();
  await Promise.race([
    new Promise<void>((resolve) => child.once("exit", () => resolve()).once("error", () => resolve())),
    delay(timeoutMs, undefined, { signal: timer.signal }).catch(() => {}),
  ]);
  timer.abort();
}

/** Process groups of the CLI's descendants, other than its own (POSIX; taskkill /T covers Windows). */
function descendantGroups(child: ChildProcess): number[] {
  if (process.platform === "win32" || child.pid === undefined) return [];
  const listing = spawnSync("ps", ["-A", "-o", "pid=,ppid=,pgid="], { encoding: "utf8", timeout: 3000 });
  const rows = (listing.stdout ?? "").trim().split("\n").map((line) => line.trim().split(/\s+/).map(Number));
  const own = rows.find(([pid]) => pid === process.pid)?.[2];
  const tree = new Set([child.pid]);
  const groups = new Set<number>();
  for (let size = 0; size !== tree.size; ) {
    size = tree.size;
    for (const [pid, ppid, pgid] of rows) {
      if (!tree.has(ppid!)) continue;
      tree.add(pid!);
      if (pgid! > 1 && pgid !== own && pgid !== child.pid) groups.add(pgid!);
    }
  }
  return [...groups];
}

async function stopTree(child: ChildProcess, groups: number[]): Promise<void> {
  // Stopping never replaces the run's own outcome.
  await stopProcessGroup(child).catch(() => {});
  await Promise.all(groups.map((pid) => stopProcessGroup({ pid } as ChildProcess).catch(() => {})));
}
