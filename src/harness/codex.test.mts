// Unit tests against a fake codex executable speaking `codex exec --experimental-json`.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createCodexHarness } from "./codex.mts";
import { dropOptionalNulls, toStrictSchema } from "./codex-schema.mts";
import { HarnessError, type HarnessEvent, type RunOptions } from "./contract.mts";

const skip = process.platform === "win32";
const root = await mkdtemp(join(tmpdir(), "aio-codex-test-"));
after(() => rm(root, { recursive: true, force: true }));

const FAKE = `#!/usr/bin/env node
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const args = process.argv.slice(2);
if (args[0] === "mcp") {
  console.log(JSON.stringify([{ name: "cloudflare" }]));
  process.exit(0);
}
const scenario = JSON.parse(fs.readFileSync(process.env.FAKE_SCENARIO, "utf8"));
const schemaAt = args.indexOf("--output-schema");
fs.writeFileSync(scenario.record, JSON.stringify({
  args, env: process.env, prompt: fs.readFileSync(0, "utf8"),
  schema: schemaAt < 0 ? undefined : JSON.parse(fs.readFileSync(args[schemaAt + 1], "utf8")),
}));
for (const event of scenario.events ?? []) console.log(JSON.stringify(event));
if (scenario.stderr) process.stderr.write(scenario.stderr);
if (scenario.hang) {
  // Like codex commands: own session, ignoring SIGTERM, one with a cleared environment below it.
  const inner = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)";
  const command = inner + "; const c = require('node:child_process').spawn(process.execPath, ['-e', " + JSON.stringify(inner) +
    "], { env: {}, stdio: 'ignore' }); require('node:fs').writeFileSync(process.argv[1], process.pid + ' ' + c.pid)";
  spawn(process.execPath, ["-e", command, scenario.pids], { detached: true, stdio: "ignore" });
  setInterval(() => {}, 1000);
} else {
  if (scenario.background) {
    const child = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
    child.unref();
    fs.writeFileSync(scenario.pids, String(child.pid));
  }
  process.exitCode = scenario.exit ?? 0;
}
`;

const fake = join(root, "codex");
await writeFile(fake, FAKE);
await chmod(fake, 0o755);

const USAGE = { input_tokens: 100, cached_input_tokens: 40, output_tokens: 7, reasoning_output_tokens: 3 };
const message = (text: string) => ({ type: "item.completed", item: { id: "m", type: "agent_message", text } });
const turn = (...events: unknown[]) => [
  { type: "thread.started", thread_id: "t1" }, { type: "turn.started" }, ...events,
  { type: "turn.completed", usage: USAGE },
];

let count = 0;
async function scenario(script: Record<string, unknown> = {}, env: Record<string, string> = {}) {
  const n = ++count;
  const record = join(root, `record-${n}.json`);
  const pids = join(root, `pids-${n}`);
  const file = join(root, `scenario-${n}.json`);
  await writeFile(file, JSON.stringify({ events: turn(message("done")), record, pids, ...script }));
  const harness = createCodexHarness({ codexPath: fake, env: { ...process.env, ...env, FAKE_SCENARIO: file }, killGraceMs: 200 });
  const run = (options: Partial<RunOptions> = {}) =>
    harness.run({ prompt: "do it", cwd: root, model: "default", permissionMode: "edit", ...options });
  return {
    harness, run, pids,
    record: () => JSON.parse(readFileSync(record, "utf8")) as { args: string[]; env: Record<string, string>; prompt: string; schema?: unknown },
  };
}

const flag = (args: string[], name: string) => args[args.indexOf(name) + 1];
const configs = (args: string[]) => args.flatMap((arg, i) => (args[i - 1] === "--config" ? [arg] : []));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // A zombie waiting to be reaped is not alive.
  return process.platform !== "linux" || !/\) Z /.test(readStat(pid));
}
const readStat = (pid: number) => (existsSync(`/proc/${pid}/stat`) ? readFileSync(`/proc/${pid}/stat`, "utf8") : ") Z ");

async function pidsIn(file: string): Promise<number[]> {
  for (let i = 0; i < 500; i++) {
    const text = existsSync(file) ? readFileSync(file, "utf8") : "";
    if (text) return text.split(" ").map(Number);
    await delay(10);
  }
  throw new Error("fake codex did not start its command");
}

test("maps events, usage and tools", { skip }, async () => {
  const item = (value: Record<string, unknown>) => ({ type: "item.completed", item: { id: "i", ...value } });
  const s = await scenario({
    events: turn(
      { type: "item.started", item: { id: "c", type: "command_execution", command: "ls", aggregated_output: "", status: "in_progress" } },
      item({ type: "command_execution", command: "ls", aggregated_output: "a\n", exit_code: 0, status: "completed" }),
      item({ type: "command_execution", command: "false", aggregated_output: "", exit_code: 1, status: "failed" }),
      item({ type: "file_change", changes: [{ path: "a.txt", kind: "add" }], status: "completed" }),
      item({ type: "mcp_tool_call", server: "s", tool: "t", arguments: { x: 1 }, status: "completed" }),
      item({ type: "web_search", query: "q" }),
      item({ type: "tool_call", tool: "exec" }),
      item({ type: "reasoning", text: "rate limit exceeded" }),
      item({ type: "error", message: "a warning" }),
      message("first"),
      message("last"),
    ),
  });
  const events: HarnessEvent[] = [];
  const result = await s.run({ onEvent: (event) => events.push(event) });
  assert.deepEqual(events.filter((e) => e.type !== "raw").slice(0, 6), [
    { type: "command_execution", command: "ls", status: "completed", exitCode: 0, output: "a\n" },
    { type: "command_execution", command: "false", status: "failed", exitCode: 1 },
    { type: "file_change", changes: [{ path: "a.txt", kind: "add" }], status: "completed" },
    { type: "tool_call", name: "mcp__s__t", input: { x: 1 } },
    { type: "tool_call", name: "web_search", input: { query: "q" } },
    { type: "error", message: "a warning" },
  ]);
  assert.equal(result.text, "last");
  assert.equal(result.harness, "codex");
  assert.deepEqual(result.toolsUsed, ["shell", "file_change", "mcp__s__t", "web_search"]);
  assert.deepEqual(result.usage, {
    inputTokens: 100, outputTokens: 7, cachedInputTokens: 40, cacheWriteInputTokens: 0, reasoningOutputTokens: 3,
  });
  assert.equal(s.record().prompt, "do it");
});

test("edit mode: workspace-write, never ask, no rules, CLI's model", { skip }, async () => {
  const s = await scenario();
  await s.run();
  const { args } = s.record();
  assert.deepEqual(args.slice(0, 2), ["exec", "--experimental-json"]);
  assert.equal(flag(args, "--sandbox"), "workspace-write");
  assert.equal(flag(args, "--cd"), root);
  assert.ok(configs(args).includes('approval_policy="never"'));
  assert.ok(configs(args).includes("features.daemon_auto_start=false"));
  for (const expected of ["features.apps=false", "features.plugins=false", "mcp_servers.cloudflare.enabled=false"]) {
    assert.ok(configs(args).includes(expected), expected);
  }
  assert.ok(args.includes("--skip-git-repo-check") && args.includes("--ignore-rules"));
  assert.ok(!args.includes("--model"));
});

test("read-only mode: read-only sandbox, never ask, no rules, connectors or MCP servers", { skip }, async () => {
  const s = await scenario();
  await s.run({ permissionMode: "read-only", model: "some-model" });
  const { args } = s.record();
  assert.equal(flag(args, "--sandbox"), "read-only");
  assert.equal(flag(args, "--model"), "some-model");
  for (const expected of ['approval_policy="never"', "features.apps=false", "features.plugins=false", "mcp_servers.cloudflare.enabled=false"]) {
    assert.ok(configs(args).includes(expected), expected);
  }
  assert.ok(args.includes("--ignore-rules"));
});

test("removes API keys from the CLI's environment unless asked to keep them", { skip }, async () => {
  const keys = { OPENAI_API_KEY: "sk-a", CODEX_API_KEY: "sk-b", KEPT: "yes" };
  const s = await scenario({}, keys);
  await s.run();
  const { env } = s.record();
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.CODEX_API_KEY, undefined);
  assert.equal(env.KEPT, "yes");
  assert.ok(env.AIO_CODEX_RUN);
  assert.equal(env.AIO_CODEX_BIN, undefined);

  const file = join(root, `scenario-${count}.json`);
  await createCodexHarness({ codexPath: fake, useApiKey: true, env: { ...process.env, ...keys, FAKE_SCENARIO: file } })
    .run({ prompt: "p", cwd: root, model: "", permissionMode: "edit" });
  assert.equal(s.record().env.OPENAI_API_KEY, "sk-a");
});

const SCHEMA = {
  type: "object",
  properties: { ok: { type: "boolean" }, note: { type: "string" } },
  required: ["ok"],
};

test("structured output: sends a strict schema, returns optional keys omitted", { skip }, async () => {
  const s = await scenario({ events: turn(message('{"ok":true,"note":null}')) });
  const result = await s.run({ outputSchema: SCHEMA });
  assert.deepEqual(result.output, { ok: true });
  assert.deepEqual(s.record().schema, {
    type: "object",
    properties: { ok: { type: "boolean" }, note: { type: ["string", "null"] } },
    required: ["ok", "note"],
    additionalProperties: false,
  });
});

test("structured output that does not fit is invalid_output", { skip }, async () => {
  for (const text of ["not json", '{"ok":"yes","note":null}', "{}"]) {
    const s = await scenario({ events: turn(message(text)) });
    await assert.rejects(s.run({ outputSchema: SCHEMA }), (error: HarnessError) =>
      error.classification === "invalid_output" && error.harness === "codex", text);
  }
});

test("strict schema adaptation is recursive", () => {
  const schema = {
    type: "object",
    properties: {
      list: { type: "array", items: { type: "object", properties: { kind: { type: "string", enum: ["a"] }, any: { anyOf: [{ type: "string" }] } } } },
      empty: { type: ["string", "null"] },
    },
    required: ["list", "empty"],
  };
  const strict = toStrictSchema(schema) as any;
  assert.deepEqual(strict.properties.list.items.required, ["kind", "any"]);
  assert.equal(strict.properties.list.items.additionalProperties, false);
  assert.deepEqual(strict.properties.list.items.properties.kind, { type: ["string", "null"], enum: ["a", null] });
  assert.deepEqual(strict.properties.list.items.properties.any, { anyOf: [{ anyOf: [{ type: "string" }] }, { type: "null" }] });
  assert.deepEqual(dropOptionalNulls({ list: [{ kind: null, any: "x" }], empty: null }, schema), { list: [{ any: "x" }], empty: null });
});

const failed = (text: string) => ({
  events: [{ type: "turn.started" }, { type: "error", message: text }, { type: "turn.failed", error: { message: text } }],
  exit: 1,
});

const FAILURES: [string, Record<string, unknown>, string][] = [
  ["usage limit", failed("You've hit your usage limit. Upgrade to Pro or try again at Dec 25th, 2099 3:05 PM."), "quota"],
  ["rate limit", failed("unexpected status 429 Too Many Requests: slow down"), "rate_limit"],
  ["model", failed(`{"type":"error","status":400,"error":{"message":"The 'nope' model is not supported when using Codex with a ChatGPT account."}}`), "model_unavailable"],
  ["401", failed("unexpected status 401 Unauthorized: missing bearer"), "not_signed_in"],
  ["not logged in (stderr only)", { events: [], stderr: "Error: Not logged in. Run `codex login` or set CODEX_API_KEY.\n", exit: 1 }, "not_signed_in"],
  ["unknown turn failure, noisy stderr", { ...failed("boom"), stderr: "ERROR mcp: unexpected status 401 Unauthorized\n" }, "unknown"],
  ["crash", { events: [], stderr: "segfault\n", exit: 2 }, "unknown"],
  ["prose is not a diagnostic", { events: [message("You've hit your usage limit")], exit: 1 }, "unknown"],
  ["stream without turn.completed", { events: [] }, "unknown"],
];

for (const [name, script, classification] of FAILURES) {
  test(`classifies: ${name}`, { skip }, async () => {
    const s = await scenario(script);
    await assert.rejects(s.run(), (error: HarnessError) => {
      assert.ok(error instanceof HarnessError);
      assert.equal(error.classification, classification, error.diagnostic);
      assert.equal(error.harness, "codex");
      if (classification === "quota") assert.equal(error.resetAt?.getFullYear(), 2099);
      return true;
    });
  });
}

test("a transient error event does not fail a completed turn", { skip }, async () => {
  const s = await scenario({ events: turn({ type: "error", message: "Reconnecting... 1/5" }, message("fine")) });
  assert.equal((await s.run()).text, "fine");
});

test("abort: cancelled, and commands in their own session are killed before rejecting", { skip, timeout: 30_000 }, async () => {
  const s = await scenario({ hang: true });
  const controller = new AbortController();
  const running = s.run({ signal: controller.signal });
  const rejected = assert.rejects(running, (error: HarnessError) => error.classification === "cancelled");
  const pids = await pidsIn(s.pids);
  assert.ok(pids.every(alive));
  controller.abort();
  await rejected;
  assert.deepEqual(pids.filter(alive), []);
});

test("an already aborted signal never starts codex", { skip }, async () => {
  const s = await scenario();
  await assert.rejects(s.run({ signal: AbortSignal.abort() }), { classification: "cancelled" });
  assert.throws(() => s.record());
});

test("commands left in the background by a finished run are stopped", { skip, timeout: 30_000 }, async () => {
  const s = await scenario({ background: true });
  await s.run();
  const pids = await pidsIn(s.pids);
  assert.deepEqual(pids.filter(alive), []);
});

test("the death of the harness process kills the run", { skip, timeout: 30_000 }, async (t) => {
  const s = await scenario({ hang: true });
  const script = `
    const { createCodexHarness } = await import(${JSON.stringify(new URL("./codex.mts", import.meta.url).href)});
    await createCodexHarness({ codexPath: ${JSON.stringify(fake)}, killGraceMs: 200 })
      .run({ prompt: "p", cwd: ${JSON.stringify(root)}, model: "default", permissionMode: "edit" });`;
  const host = spawn(process.execPath,
    ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", "--input-type=module", "-e", script],
    { env: { ...process.env, FAKE_SCENARIO: join(root, `scenario-${count}.json`) }, stdio: "ignore" });
  t.after(() => host.kill("SIGKILL"));
  const pids = await pidsIn(s.pids);
  host.kill("SIGKILL");
  await once(host, "exit");
  for (let i = 0; i < 500 && pids.some(alive); i++) await delay(10);
  assert.deepEqual(pids.filter(alive), []);
});
