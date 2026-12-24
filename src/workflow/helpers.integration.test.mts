// Workflow helpers on a real daemon and engine, with fake harnesses only.
// AIO_INTEGRATION=1 node --experimental-strip-types --test <this file>
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isAlive } from "../daemon/proc.mts";
import { readState } from "../daemon/state.mts";
import { portIsFree } from "../adapters/inngest/services/net.mts";
import { ANSWER_EVENT, APPROVAL_EVENT, PENDING_STEP_PREFIX } from "../events.mts";

const enabled = process.env.AIO_INTEGRATION === "1";
const repository = fileURLToPath(new URL("../..", import.meta.url));
const temporary = enabled ? realpathSync(mkdtempSync(join(tmpdir(), "aio-helpers-it-"))) : "";
const dataDir = join(temporary, "data");
const root = join(temporary, "helpers");
const ports = { AIO_PORT_INNGEST: "38288", AIO_PORT_CONNECT_GATEWAY: "38289", AIO_PORT_CONNECT_GATEWAY_GRPC: "35052", AIO_PORT_CONNECT_EXECUTOR_GRPC: "35053", AIO_PORT_REDIS: "36391" };
const env: NodeJS.ProcessEnv = { ...process.env, ...ports, AIO_DATA_DIR: dataDir, XDG_CONFIG_HOME: join(temporary, "config"), AIO_NO_UPDATE_CHECK: "1", AIO_STOP_TIMEOUT_MS: "10000" };

const profiles = `profiles:
  mid:
    - { harness: limited, model: m }
  low:
    - { harness: judge, model: j }
`;

const workflow = `export default (aio: any) => {
  let calls = 0;
  aio.registerHarness("limited", aio.createFakeHarness(() =>
    calls++ === 0
      ? { error: Object.assign(new Error("usage limit reached, try again in 2 seconds")) }
      : { text: "implemented" }, "limited"));
  aio.registerHarness("judge", aio.createFakeHarness({
    output: { criteria: [{ criterion: "The check passes", status: "satisfied", evidence: "ok in the output" }] },
    text: "{}",
  }, "judge"));
  return aio.workflow("flow", {}, async ({ agent, validate, script, approve, ask }: any) => {
    const check = await script("check", process.execPath, ["-e", "console.log('ok')"]);
    const work = await agent("implement", undefined, "Implement it");
    const verdict = await validate("validate", { criteria: ["The check passes"], context: check });
    const approval = await approve("ship:v1.0", { message: "Ship it?", timeout: "5m" });
    const answer = await ask("name", { question: "Which name?", timeout: "5m" });
    const silent = await ask("silent", { question: "Anyone?", timeout: "5s" });
    return { check, work: { text: work.text, attempts: work.attempts.length }, verdict: verdict.allSatisfied, approval, answer, silent };
  });
};
`;

const aio = (...args: string[]) => {
  const result = spawnSync(process.execPath, [join(repository, "bin", "aio.js"), ...args], { cwd: root, env, encoding: "utf8", timeout: 200_000 });
  return { code: result.status, output: result.stdout + result.stderr };
};
const state = () => readState(dataDir)!;
const keys = () => JSON.parse(readFileSync(join(dataDir, "keys.json"), "utf8"));
const daemonLog = () => (existsSync(join(dataDir, "logs", "daemon.log")) ? readFileSync(join(dataDir, "logs", "daemon.log"), "utf8").slice(-4000) : "");

async function until<T>(what: string, probe: () => T | Promise<T>, timeoutMs = 30_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}\n${daemonLog()}`);
    await sleep(250);
  }
}

async function send(name: string, data: object): Promise<string> {
  const response = await fetch(`${state().url}/e/${keys().eventKey}`, { method: "POST", body: JSON.stringify({ name, data }) });
  assert.equal(response.status, 200);
  return ((await response.json()) as { ids: string[] }).ids[0]!;
}

async function api(path: string): Promise<any> {
  const response = await fetch(`${state().url}${path}`, { headers: { Authorization: `Bearer ${keys().signingKey}` } }).catch(() => undefined);
  return response?.ok ? response.json() : undefined;
}

after(() => {
  if (!enabled) return;
  aio("daemon", "stop");
  rmSync(temporary, { recursive: true, force: true });
});

test("script, agent quota wait, validation and human requests run on the engine", { skip: !enabled, timeout: 600_000 }, async () => {
  try {
    execFileSync("npm", ["run", "--silent", "build"], { cwd: repository, stdio: "pipe" });
  } catch {}
  mkdirSync(join(root, ".aio", "workflows"), { recursive: true });
  mkdirSync(join(temporary, "config", "aio"), { recursive: true });
  writeFileSync(join(root, "package.json"), "{}");
  writeFileSync(join(root, ".aio", "workflows", "flow.ts"), workflow);
  writeFileSync(join(temporary, "config", "aio", "model-profiles.yaml"), profiles);
  assert.match(aio("project", "ls").output, /helpers/);
  const start = aio("daemon", "start");
  assert.equal(start.code, 0, start.output);
  assert.match(start.output, /helpers\/flow/);
  const processes = [state().daemon, ...state().services.map(({ ref }) => ref), ...state().workers];

  const eventId = await send("aio/run.helpers.flow", {});
  const run = async () => (await api(`/v1/events/${eventId}/runs`))?.data?.[0];
  const runId: string = (await until("the run", run)).run_id;
  const trace = async () => JSON.stringify((await api(`/v2/runs/${runId}/trace?includeOutput=true`)) ?? "");
  // The quota wait is at least a minute.
  const waitingFor = (stepId: string) =>
    until(`the request ${stepId}`, async () => (await trace()).includes(PENDING_STEP_PREFIX + stepId), 150_000).then(() => sleep(3000));

  await waitingFor("ship:v1.0");
  // Another step or another run must not resume the wait.
  await send(APPROVAL_EVENT, { runId, stepId: "other", decision: "reject", by: "it" });
  await send(APPROVAL_EVENT, { runId: "01OTHER", stepId: "ship:v1.0", decision: "reject", by: "it" });
  await sleep(2000);
  assert.ok(!(await trace()).includes(PENDING_STEP_PREFIX + "name"));
  await send(APPROVAL_EVENT, { runId, stepId: "ship:v1.0", decision: "approve", comment: "go", by: "it" });
  await waitingFor("name");
  await send(ANSWER_EVENT, { runId, stepId: "name", answer: "Ada", by: "it" });

  const done = await until("the end of the run", async () => {
    const current = await run();
    return ["Completed", "Failed", "Cancelled"].includes(current?.status) ? current : undefined;
  }, 60_000);
  assert.equal(done.status, "Completed", JSON.stringify(done));
  console.log("run output", JSON.stringify(done.output));
  assert.equal(done.output.check.stdout, "ok\n");
  assert.deepEqual(done.output.work, { text: "implemented", attempts: 1 });
  assert.equal(done.output.verdict, true);
  assert.deepEqual(done.output.approval, { decision: "approve", comment: "go", by: "it" });
  assert.deepEqual(done.output.answer, { timedOut: false, answer: "Ada", by: "it" });
  assert.deepEqual(done.output.silent, { timedOut: true });
  assert.match(await trace(), /implement:wait-1/);
  assert.ok(existsSync(join(dataDir, "runs", runId, "implement.1.jsonl")));

  assert.match(aio("daemon", "stop").output, /aio daemon stopped/);
  assert.deepEqual(processes.filter(isAlive), []);
  for (const port of Object.values(ports)) assert.equal(await portIsFree(Number(port)), true, `port ${port}`);
});
