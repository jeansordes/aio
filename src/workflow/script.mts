// Deterministic commands (spec 06.04.00): no shell, bounded output, the whole process group stopped.
import { spawn, type ChildProcess } from "node:child_process";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { stopProcessGroup } from "../harness/process.mts";

export const SCRIPT_TIMEOUT_MS = 600_000;
/** Characters kept from the end of stdout and of stderr. */
export const SCRIPT_OUTPUT_LIMIT = 16_000;

export type ScriptOptions = {
  /** Relative to the project root, which is the default. */
  cwd?: string;
  /** Default 10 minutes. */
  timeoutMs?: number;
  /** Added to the environment of the worker; undefined removes a variable. */
  env?: Record<string, string | undefined>;
};

export type ScriptResult = {
  /** Exit status 0 within the timeout. */
  ok: boolean;
  /** Null when killed by a signal or never started. */
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
};

// A worker that exits while a script runs must not leave its group behind.
const running = new Set<ChildProcess>();
process.on("exit", () => {
  for (const child of running) {
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch {}
  }
});

function tail(stream: NodeJS.ReadableStream) {
  let text = "";
  let dropped = 0;
  const trim = () => {
    let cut = text.length - SCRIPT_OUTPUT_LIMIT;
    if (cut <= 0) return;
    // Do not cut a surrogate pair in half.
    const first = text.charCodeAt(cut);
    if (first >= 0xdc00 && first <= 0xdfff) cut += 1;
    dropped += cut;
    text = text.slice(cut);
  };
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    text += chunk;
    if (text.length > 2 * SCRIPT_OUTPUT_LIMIT) trim();
  });
  return () => {
    trim();
    return dropped ? `[${dropped} earlier characters dropped]\n${text}` : text;
  };
}

/** Rejects only when `signal` aborts; a command that fails or cannot start is a result. */
export async function runScript(
  command: string,
  args: readonly string[],
  { root, cwd, timeoutMs = SCRIPT_TIMEOUT_MS, env, baseEnv, signal }: ScriptOptions & {
    root: string;
    baseEnv: NodeJS.ProcessEnv;
    signal?: AbortSignal | undefined;
  },
): Promise<ScriptResult> {
  signal?.throwIfAborted();
  const failed = (error: Error): ScriptResult => ({
    ok: false, exitCode: null, signal: null, stdout: "", stderr: error.message, timedOut: false,
  });
  let child: ChildProcess;
  try {
    child = spawn(command, args, {
      cwd: resolve(root, cwd ?? "."),
      env: { ...baseEnv, ...env },
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    return failed(error as Error);
  }
  const stdout = tail(child.stdout!);
  const stderr = tail(child.stderr!);
  const closed = new Promise<void>((done) => child.once("close", () => done()));
  const exited = new Promise<Error | undefined>((done) => {
    child.once("exit", () => done(undefined));
    child.once("error", done);
  });
  if (child.pid === undefined) return failed((await exited) ?? new Error(`Could not start ${command}`));
  running.add(child);

  let timedOut = false;
  let stopping: Promise<void> | undefined;
  const stop = () => (stopping ??= stopProcessGroup(child));
  const onAbort = () => void stop().catch(() => {});
  const timer = setTimeout(() => {
    timedOut = true;
    onAbort();
  }, Math.min(timeoutMs, 2 ** 31 - 1));
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    await exited;
    clearTimeout(timer);
    // Also after a normal exit: background processes of the command do not outlive the step.
    await stop();
    // A process that left the group may still hold the pipes.
    const limit = new AbortController();
    await Promise.race([closed, delay(1000, undefined, { signal: limit.signal }).catch(() => {})]);
    limit.abort();
    child.stdout!.destroy();
    child.stderr!.destroy();
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    running.delete(child);
  }
  signal?.throwIfAborted();
  return {
    ok: !timedOut && child.exitCode === 0,
    exitCode: child.exitCode,
    signal: child.signalCode,
    stdout: stdout(),
    stderr: stderr(),
    timedOut,
  };
}
