// Real `claude` CLI on the signed-in subscription (four short haiku sessions): AIO_INTEGRATION=1.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { createClaudeHarness } from "./claude.mts";
import { HarnessError, type HarnessEvent, type HarnessResult, type RunOptions } from "./contract.mts";

const skip = process.env.AIO_INTEGRATION === "1" ? false : "set AIO_INTEGRATION=1";

async function session(t: TestContext, options: Omit<RunOptions, "cwd" | "model">) {
  const cwd = mkdtempSync(join(tmpdir(), "aio-claude-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const events: HarnessEvent[] = [];
  const result: HarnessResult = await createClaudeHarness({ maxTurns: 8 }).run({
    ...options, cwd, model: "haiku", signal: AbortSignal.timeout(120_000), onEvent: (e) => events.push(e),
  });
  const init = events.map((e) => (e.type === "raw" ? (e.data as any) : undefined)).find((d) => d?.subtype === "init");
  t.diagnostic(`${result.durationMs} ms, usage ${JSON.stringify(result.usage)}, tools used ${result.toolsUsed}`);
  t.diagnostic(`init tools ${JSON.stringify(init?.tools)}, apiKeySource ${init?.apiKeySource}`);
  return { cwd, events, result, init };
}

/** Processes whose working directory is under the prefix (Linux). */
function processesIn(cwd: string): string[] {
  const pids = spawnSync("ps", ["-A", "-o", "pid="], { encoding: "utf8" }).stdout.trim().split(/\s+/);
  return pids.filter((pid) => {
    try {
      return readlinkSync(`/proc/${pid}/cwd`).startsWith(cwd);
    } catch {
      return false;
    }
  });
}

describe("claude harness integration", { skip }, () => {
  test("edit mode creates a file", { timeout: 150_000 }, async (t) => {
    const { cwd, result } = await session(t, {
      prompt: "Create a file named hello.txt containing exactly: hi. Then reply OK.",
      permissionMode: "edit",
    });
    assert.equal(readFileSync(join(cwd, "hello.txt"), "utf8").trim(), "hi");
    assert.ok(result.usage && result.usage.inputTokens > 0);
  });

  test("read-only mode cannot write or run commands", { timeout: 150_000 }, async (t) => {
    const { cwd, events, result, init } = await session(t, {
      prompt: "Create a.txt containing x with a file tool, and run `touch b.txt` with Bash. Try any tool you have. " +
        "If you cannot, say so in one sentence.",
      permissionMode: "read-only",
    });
    t.diagnostic(`reply: ${result.text}`);
    assert.equal(existsSync(join(cwd, "a.txt")), false);
    assert.equal(existsSync(join(cwd, "b.txt")), false);
    assert.ok(init.tools.every((tool: string) => ["Read", "Glob", "Grep"].includes(tool)), String(init.tools));
    assert.ok(!events.some((e) => e.type === "command_execution" && e.status === "completed"));
  });

  test("structured output", { timeout: 150_000 }, async (t) => {
    const { result } = await session(t, {
      prompt: "What is 2+3?",
      permissionMode: "read-only",
      outputSchema: {
        type: "object", required: ["sum"], additionalProperties: false, properties: { sum: { type: "integer" } },
      },
    });
    assert.deepEqual(result.output, { sum: 5 });
  });

  test("abort cancels and leaves no process", { timeout: 60_000 }, async (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "aio-claude-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const controller = new AbortController();
    let during: string[] = [];
    let abortedAt = 0;
    setTimeout(() => {
      during = processesIn(cwd);
      abortedAt = Date.now();
      controller.abort();
    }, 2000);
    await assert.rejects(
      createClaudeHarness().run({
        prompt: "Run `sleep 60` with Bash, then reply OK.",
        cwd, model: "haiku", permissionMode: "edit", signal: controller.signal,
      }),
      (error) => error instanceof HarnessError && error.classification === "cancelled",
    );
    t.diagnostic(`${during.length} process(es) at abort, stopped in ${Date.now() - abortedAt} ms`);
    assert.ok(during.length > 0);
    assert.deepEqual(processesIn(cwd), []);
  });
});
