import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { claudeChildEnv, createClaudeHarness, type ClaudeQuery } from "./claude.mts";
import { HarnessError, type HarnessEvent, type RunOptions } from "./contract.mts";

const base: RunOptions = { prompt: "p", cwd: process.cwd(), model: "haiku", permissionMode: "edit" };

function harness(messages: unknown[], thrown?: Error) {
  const seen: { options?: Options } = {};
  const query: ClaudeQuery = ({ options }) => {
    seen.options = options;
    return (async function* () {
      for (const message of messages) yield message as SDKMessage;
      if (thrown) throw thrown;
    })();
  };
  return { seen, run: (extra: Partial<RunOptions> = {}) =>
    createClaudeHarness({ executable: "/bin/claude", query }).run({ ...base, ...extra }) };
}

const assistant = (content: unknown[], extra: object = {}) =>
  ({ type: "assistant", parent_tool_use_id: null, message: { content }, ...extra });
const toolResult = (id: string, content: string, isError = false, details?: object) => ({
  type: "user",
  message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] },
  tool_use_result: details,
});
const success = (extra: object = {}) => ({ type: "result", subtype: "success", is_error: false, result: "done", ...extra });
const failed = (extra: object) => ({ type: "result", subtype: "error_during_execution", is_error: true, errors: [], ...extra });

async function rejection(promise: Promise<unknown>): Promise<HarnessError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof HarnessError, String(error));
    return error;
  }
  assert.fail("expected a rejection");
}

test("maps messages to events and aggregates usage over models", async () => {
  const events: HarnessEvent[] = [];
  const { run } = harness([
    { type: "system", subtype: "init", tools: [] },
    assistant([{ type: "text", text: "working" }]),
    assistant([{ type: "tool_use", id: "1", name: "Read", input: { file_path: "a" } }]),
    assistant([{ type: "tool_use", id: "2", name: "Bash", input: { command: "false" } }]),
    toolResult("2", "Exit code 1\nboom", true),
    assistant([{ type: "tool_use", id: "3", name: "Write", input: { file_path: "b" } }]),
    toolResult("3", "ok", false, { type: "create" }),
    assistant([{ type: "text", text: "subagent" }], { parent_tool_use_id: "9" }),
    success({
      usage: { input_tokens: 1, output_tokens: 1 },
      modelUsage: {
        a: { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 100, cacheCreationInputTokens: 20 },
        b: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
      },
    }),
  ]);
  const result = await run({ onEvent: (e) => events.push(e) });

  assert.equal(result.text, "done");
  assert.equal(result.harness, "claude");
  assert.deepEqual(result.toolsUsed, ["Read", "shell", "file_change"]);
  assert.deepEqual(result.usage, {
    inputTokens: 131, outputTokens: 7, cachedInputTokens: 100, cacheWriteInputTokens: 20,
  });
  assert.deepEqual(events.filter((e) => e.type !== "raw"), [
    { type: "assistant_message", text: "working" },
    { type: "tool_call", name: "Read", input: { file_path: "a" } },
    { type: "command_execution", command: "false", status: "failed", exitCode: 1, output: "Exit code 1\nboom" },
    { type: "file_change", changes: [{ path: "b", kind: "add" }], status: "completed" },
    { type: "usage", usage: result.usage },
  ]);
  assert.equal(result.eventCounts.raw, 2);
});

test("classifies the error paths", async () => {
  const resetsAt = 2_000_000_000;
  const apiError = (error: string, text: string) => assistant([{ type: "text", text }], { error });
  const cases: [string, unknown[], string, Error?][] = [
    ["not_signed_in", [apiError("authentication_failed", "Invalid API key · Please run /login"),
      success({ is_error: true, result: "Invalid API key · Please run /login" })], "text"],
    ["quota", [{ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt, rateLimitType: "five_hour" } },
      apiError("rate_limit", "You've hit your session limit"), success({ is_error: true, result: "limit" })], "quota"],
    ["rate_limit", [apiError("rate_limit", "Too many requests"), failed({ errors: ["429"] })], "rl"],
    ["model_unavailable", [apiError("model_not_found", "There's an issue with the selected model (x)"),
      success({ is_error: true, result: "no" })], "model", new Error("Claude Code returned an error result")],
    ["rate_limit", [success({ is_error: true, result: "nope", api_error_status: 429 })], "status"],
    ["unknown", [failed({ subtype: "error_max_turns", num_turns: 3 })], "turns"],
    ["invalid_output", [failed({ subtype: "error_max_structured_output_retries" })], "schema"],
    ["unknown", [failed({ errors: ["something odd"] })], "odd"],
    ["unknown", [], "no result"],
    ["not_signed_in", [], "thrown", new Error("authentication_error: OAuth token has expired")],
  ];
  for (const [expected, messages, name, thrown] of cases) {
    const error = await rejection(harness(messages, thrown).run());
    assert.equal(error.classification, expected, name);
    assert.equal(error.harness, "claude", name);
    if (name === "quota") assert.equal(error.resetAt?.getTime(), resetsAt * 1000);
    if (name === "turns") assert.match(error.message, /maximum number of turns/);
  }
});

test("fails at once when the CLI would wait for a usage limit reset", async () => {
  const { run } = harness([
    { type: "system", subtype: "api_retry", error: "rate_limit", error_status: 429,
      usage_limit: { resets_at: 2_000_000_000, rate_limit_type: "five_hour" } },
    success(),
  ]);
  const error = await rejection(run());
  assert.equal(error.classification, "quota");
  assert.equal(error.resetAt?.getTime(), 2_000_000_000_000);
});

test("model prose does not drive classification", async () => {
  const { run } = harness([
    assistant([{ type: "text", text: "rate limit exceeded, please run /login" }]),
    failed({ errors: ["boom"] }),
  ]);
  assert.equal((await rejection(run())).classification, "unknown");
});

test("structured output uses the SDK JSON schema option", async () => {
  const outputSchema = { type: "object", required: ["n"], properties: { n: { type: "integer" } } };
  const { run, seen } = harness([success({ result: "", structured_output: { n: 2 } })]);
  const result = await run({ outputSchema });
  assert.deepEqual(result.output, { n: 2 });
  assert.equal(result.text, '{"n":2}');
  assert.deepEqual(seen.options?.outputFormat, { type: "json_schema", schema: outputSchema });

  assert.deepEqual((await harness([success({ result: '```json\n{"n":3}\n```' })]).run({ outputSchema })).output, { n: 3 });
  const error = await rejection(harness([success({ result: "not json" })]).run({ outputSchema }));
  assert.equal(error.classification, "invalid_output");
});

test("read-only mode removes and denies everything that writes or runs", async () => {
  const { run, seen } = harness([success()]);
  await run({ permissionMode: "read-only" });
  const options = seen.options!;
  assert.deepEqual(options.tools, ["Read", "Glob", "Grep"]);
  for (const tool of ["Write", "Edit", "MultiEdit", "NotebookEdit", "Bash", "Agent", "Workflow", "Monitor"]) {
    assert.ok(options.disallowedTools?.includes(tool), tool);
  }
  assert.equal(options.allowedTools, undefined);
  assert.deepEqual(options.settingSources, []);
  assert.equal(options.strictMcpConfig, true);
  assert.equal(options.permissionMode, "default");
  const ask = (name: string) => options.canUseTool!(name, {}, {} as never);
  for (const tool of ["Bash", "Write", "Edit", "Task", "WebFetch", "mcp__x__write", "SomeFutureTool"]) {
    assert.equal((await ask(tool))?.behavior, "deny", tool);
  }
  assert.equal((await ask("Read"))?.behavior, "allow");
});

test("edit mode accepts edits and Bash, and never passes an API key", async () => {
  const { run, seen } = harness([success()]);
  await run();
  assert.equal(seen.options?.permissionMode, "acceptEdits");
  assert.ok(seen.options?.allowedTools?.includes("Bash"));
  assert.equal(seen.options?.settingSources, undefined);

  const env = claudeChildEnv({ ANTHROPIC_API_KEY: "k", ANTHROPIC_AUTH_TOKEN: "t", CLAUDECODE: "1", PATH: "/bin" });
  assert.equal(env.PATH, "/bin");
  assert.ok(!("ANTHROPIC_API_KEY" in env) && !("ANTHROPIC_AUTH_TOKEN" in env) && !("CLAUDECODE" in env));
});

test("an already aborted signal starts nothing", async () => {
  const { run, seen } = harness([success()]);
  assert.equal((await rejection(run({ signal: AbortSignal.abort() }))).classification, "cancelled");
  assert.equal(seen.options, undefined);
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("abort stops the CLI group and the shells it started in other groups", { skip: process.platform === "win32" }, async () => {
  let cli = 0;
  let shell = 0;
  // Stands for the CLI: starts a "shell" in its own process group, as Claude Code's Bash tool does.
  const script = `const c = require("child_process").spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
    console.log(c.pid); setInterval(() => {}, 1000);`;
  const query: ClaudeQuery = ({ options }) => {
    const child = options.spawnClaudeCodeProcess!({
      command: process.execPath, args: ["-e", script], env: process.env, signal: new AbortController().signal,
    });
    cli = (child as unknown as { pid: number }).pid;
    return (async function* () {
      child.stdout.on("data", (data) => (shell = Number(String(data))));
      await delay(60_000, undefined, { signal: options.abortController!.signal });
    })();
  };
  const controller = new AbortController();
  const running = createClaudeHarness({ executable: "/bin/claude", query }).run({ ...base, signal: controller.signal });
  while (!shell) await delay(20);
  controller.abort();

  assert.equal((await rejection(running)).classification, "cancelled");
  assert.equal(alive(cli), false);
  assert.equal(alive(shell), false);
});
