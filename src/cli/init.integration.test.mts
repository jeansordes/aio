// aio init, then the shipped Goal template on a real daemon with a fake harness.
// AIO_INTEGRATION=1 node --experimental-strip-types --test <this file>
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isAlive } from "../daemon/proc.mts";
import { readState } from "../daemon/state.mts";
import { portIsFree } from "../adapters/inngest/services/net.mts";

const enabled = process.env.AIO_INTEGRATION === "1";
const repository = fileURLToPath(new URL("../..", import.meta.url));
const temporary = enabled ? realpathSync(mkdtempSync(join(tmpdir(), "aio-init-it-"))) : "";
const dataDir = join(temporary, "data");
const root = join(temporary, "demo");
const ports = { AIO_PORT_INNGEST: "58288", AIO_PORT_CONNECT_GATEWAY: "58289", AIO_PORT_CONNECT_GATEWAY_GRPC: "55052", AIO_PORT_CONNECT_EXECUTOR_GRPC: "55053", AIO_PORT_REDIS: "56391" };
const env: NodeJS.ProcessEnv = { ...process.env, ...ports, AIO_DATA_DIR: dataDir, XDG_CONFIG_HOME: join(temporary, "config"), AIO_NO_UPDATE_CHECK: "1", AIO_STOP_TIMEOUT_MS: "10000" };
const bin = join(repository, "bin", "aio.js");

const aio = (...args: string[]) => {
  const result = spawnSync(process.execPath, [bin, ...args], { cwd: root, env, encoding: "utf8", timeout: 200_000 });
  return { code: result.status, output: result.stdout + result.stderr, stdout: result.stdout.trim() };
};
const ok = (...args: string[]) => {
  const result = aio(...args);
  assert.equal(result.code, 0, `aio ${args.join(" ")}\n${result.output}`);
  return result.stdout;
};

// Registers the fake harness of the profiles for the project; goal.ts stays as shipped.
// The action adds a line to progress.txt, the validator is satisfied from the second line on.
const fakes = `import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export default (aio: any) => {
  aio.registerHarness("fake", aio.createFakeHarness((options: any) => {
    const progress = join(aio.root, "progress.txt");
    if (options.permissionMode !== "read-only") {
      appendFileSync(progress, "x\\n");
      appendFileSync(join(aio.root, "prompts.txt"), options.prompt + "\\n=====\\n");
      return { text: "done" };
    }
    const lines = existsSync(progress) ? readFileSync(progress, "utf8").trim().split("\\n").length : 0;
    return { output: { criteria: [{ criterion: "Two lines", status: lines > 1 ? "satisfied" : "not_satisfied", evidence: "progress.txt has " + lines + " line(s)" }] } };
  }, "fake"));
  return [];
};
`;

before(() => {
  if (!enabled) return;
  // tsc emits even when unrelated files have errors.
  try {
    execFileSync("npm", ["run", "--silent", "build"], { cwd: repository, stdio: "pipe" });
  } catch {}
  mkdirSync(join(temporary, "config", "aio"), { recursive: true });
  writeFileSync(
    join(temporary, "config", "aio", "model-profiles.yaml"),
    "profiles:\n  low:\n    - { harness: fake, model: fake }\n  mid:\n    - { harness: fake, model: fake }\n",
  );
  mkdirSync(root, { recursive: true });
});

after(() => {
  if (!enabled) return;
  aio("daemon", "stop");
  rmSync(temporary, { recursive: true, force: true });
});

test("init, type-check, then run goal with one correction round", { skip: !enabled, timeout: 300_000 }, async () => {
  assert.match(ok("init"), /Registered project "demo"/);
  // The editor types resolve from the scaffolded project, through the link and the built package.
  const tsc = join(repository, "node_modules", "typescript", "bin", "tsc");
  const check = spawnSync(process.execPath, [tsc, "-p", ".aio", "--traceResolution"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 27 });
  assert.equal(check.status, 0, check.stdout.split("\n").filter((line) => line.includes("error")).join("\n"));
  assert.match(check.stdout, /'@jeansordes\/aio' was successfully resolved to '[^']*dist\/index\.d\.mts'/);
  writeFileSync(join(root, ".aio", "workflows", "00-fakes.ts"), fakes);

  ok("daemon", "start");
  const state = readState(dataDir)!;
  const processes = [state.daemon, state.redis!, state.inngest!, ...state.workers];

  assert.match(aio("run", "goal", "{}").output, /objective must be a non-empty text/);
  const input = {
    objective: "Write two lines",
    criteria: ["Two lines"],
    testCommand: ["node", "-e", "process.exit(require('node:fs').readFileSync('progress.txt','utf8').length > 2 ? 0 : 1)"],
  };
  const runId = ok("run", "goal", JSON.stringify(input));
  const deadline = Date.now() + 120_000;
  let status = "";
  while (!/Status: (completed|failed|cancelled)/.test(status)) {
    assert.ok(Date.now() < deadline, `timed out\n${status}`);
    await sleep(500);
    status = ok("status", runId);
  }
  assert.match(status, /Status: completed/);
  assert.match(status, /"rounds": 2/);
  for (const step of ["action-1", "test-1", "validate-1", "action-2", "test-2", "validate-2"]) assert.match(status, new RegExp(step));
  assert.match(readFileSync(join(root, "prompts.txt"), "utf8"), /=====[\s\S]*found these problems[\s\S]*progress\.txt has 1 line[\s\S]*Test command/);

  ok("daemon", "stop");
  assert.deepEqual(processes.filter(isAlive), []);
  for (const port of Object.values(ports)) assert.equal(await portIsFree(Number(port)), true, `port ${port}`);
});
