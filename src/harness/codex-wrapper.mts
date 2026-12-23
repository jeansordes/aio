// Runs between the Codex SDK and the codex CLI: the SDK spawns the CLI without `detached`
// and only signals that one process. This wrapper starts codex as a process group leader,
// shares its stdio, and kills the whole run when codex exits, when it is signalled or when
// the harness process dies.
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { dirname } from "node:path";
import { killRun, RUN_MARKER } from "./codex-reap.mts";
import { stopProcessGroup } from "./process.mts";

const { AIO_CODEX_BIN: bin, AIO_CODEX_PARENT: parent, AIO_CODEX_LAUNCHER: launcher, AIO_CODEX_GRACE_MS: grace, ...env } = process.env;
const runId = env[RUN_MARKER]!;
const graceMs = Number(grace);

let stopping: Promise<void> | undefined;
let interrupted: NodeJS.Signals | undefined;

// Handlers come first, so that no signal can leave a started codex behind.
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => stop(signal));
if (process.ppid !== Number(parent)) process.exit(1); // the harness is already gone

// --ignore-rules: the user's execpolicy "allow" rules run commands outside the sandbox.
const child = spawn(bin!, [...process.argv.slice(2), "--ignore-rules"], { env, stdio: "inherit", detached: true });
const watch = setInterval(() => {
  if (process.ppid === Number(parent)) return;
  // Nobody else is left to remove the launcher.
  rmSync(dirname(launcher!), { recursive: true, force: true });
  stop("SIGTERM");
}, 250);

function stop(signal: NodeJS.Signals): void {
  interrupted ??= signal;
  stopping ??= cleanUp().then(() => exit(null, interrupted!));
}

async function cleanUp(): Promise<void> {
  // Signal codex's group and everything it started at once: once codex dies, they reparent.
  const all = killRun(runId, { graceMs, roots: child.pid === undefined ? [] : [child.pid] });
  await Promise.all([all, stopProcessGroup(child, { graceMs })]);
}

function exit(code: number | null, signal: NodeJS.Signals | null): void {
  clearInterval(watch);
  if (!signal) process.exit(code ?? 1);
  process.removeAllListeners(signal);
  process.kill(process.pid, signal); // so the SDK reports the signal
}

child.on("error", (error) => {
  process.stderr.write(`Cannot start codex: ${error.message}\n`, () => process.exit(127));
});
child.on("exit", (code, signal) => {
  // Commands left in the background by a finished run are stopped too.
  stopping ??= cleanUp().then(() => exit(code, signal));
});
