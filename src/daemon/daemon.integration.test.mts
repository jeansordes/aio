// Real daemon, engine and worker. AIO_INTEGRATION=1 node --experimental-strip-types --test <this file>
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { portIsFree } from "../adapters/inngest/services/net.mts";
import { isAlive } from "./proc.mts";
import { readState } from "./state.mts";

const enabled = process.env.AIO_INTEGRATION === "1";
const repository = fileURLToPath(new URL("../..", import.meta.url));
const temporary = enabled ? realpathSync(mkdtempSync(join(tmpdir(), "aio-daemon-it-"))) : "";
const dataDir = join(temporary, "data");
const root = join(temporary, "Demo App");
const workflows = join(root, ".aio", "workflows");
const trace = join(temporary, "trace.log");
const ports = { AIO_PORT_INNGEST: "28288", AIO_PORT_CONNECT_GATEWAY: "28289", AIO_PORT_CONNECT_GATEWAY_GRPC: "25052", AIO_PORT_CONNECT_EXECUTOR_GRPC: "25053", AIO_PORT_REDIS: "26391" };
const env: NodeJS.ProcessEnv = { ...process.env, ...ports, AIO_DATA_DIR: dataDir, XDG_CONFIG_HOME: join(temporary, "config"), AIO_NO_UPDATE_CHECK: "1", AIO_STOP_TIMEOUT_MS: "10000" };

const aio = (...args: string[]) => {
  const result = spawnSync(process.execPath, [join(repository, "bin", "aio.js"), ...args], { cwd: root, env, encoding: "utf8", timeout: 200_000 });
  return { code: result.status, output: result.stdout + result.stderr };
};

const hello = (greeting: string) => `import type { AioContext } from "@jeansordes/aio";
import { appendFileSync } from "node:fs";
const trace = (line: string) => appendFileSync(${JSON.stringify(trace)}, line + "\\n");

export default (aio: AioContext) =>
  aio.workflow<{ name: string }>(
    "hello",
    { description: "Two steps", input: (data: any) => { if (typeof data.name !== "string") throw new Error("name is required"); return data; } },
    async ({ input, run, agentStep }) => {
      const greeting: string = await run("greet", () => ${JSON.stringify(greeting)} + " " + input.name);
      const agent = aio.createFakeHarness((options) => { trace("agent:" + options.prompt.split("\\n")[0]); return { text: greeting + "!" }; });
      const result = await agentStep("agent", agent, { prompt: "Say it", model: "fake", permissionMode: "read-only" });
      return result.text;
    },
  );
`;

const others = `export default (aio: any) => {
  const options = { prompt: "Work", model: "fake", permissionMode: "edit" };
  const quick = aio.createFakeHarness({ text: "ok" });
  return [
    aio.workflow("limited", { maxInvocations: 1 }, async ({ agentStep }: any) => {
      await agentStep("a", quick, options);
      await agentStep("b", quick, options);
    }),
    aio.workflow("timed", { timeout: "3s" }, async ({ agentStep }: any) => agentStep("a", aio.createFakeHarness({ hang: true }), options)),
    aio.workflow("broken-input", { input: () => { throw new Error("always"); } }, () => 1),
  ];
};
`;

const slow = `import { appendFileSync } from "node:fs";
export default (aio: any) =>
  aio.workflow("slow", {}, async ({ agentStep, run }: any) => {
    const agent = aio.createFakeHarness((options: any) => {
      appendFileSync(${JSON.stringify(trace)}, "slow:" + options.attempt.number + ":" + options.prompt.replace(/\\n/g, " ") + "\\n");
      return { text: "done", delayMs: 8000 };
    });
    const result = await agentStep("long", agent, { prompt: "Long work", model: "fake", permissionMode: "edit" });
    return run("after", () => result.text);
  });
`;

const state = () => readState(dataDir)!;
const keys = () => JSON.parse(readFileSync(join(dataDir, "keys.json"), "utf8"));

async function until<T>(what: string, probe: () => T | Promise<T>, timeoutMs = 30_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}\n${existsSync(join(dataDir, "logs", "daemon.log")) ? readFileSync(join(dataDir, "logs", "daemon.log"), "utf8").slice(-4000) : ""}`);
    await sleep(250);
  }
}

async function send(workflow: string, data: object): Promise<string> {
  const response = await fetch(`${state().url}/e/${keys().eventKey}`, { method: "POST", body: JSON.stringify({ name: `aio/run.demo-app.${workflow}`, data }) });
  assert.equal(response.status, 200);
  return ((await response.json()) as { ids: string[] }).ids[0]!;
}

async function runs(eventId: string): Promise<{ status: string; output?: any }[]> {
  // A pooled connection to a restarted server fails once: the caller polls again.
  const response = await fetch(`${state().url}/v1/events/${eventId}/runs`, { headers: { Authorization: `Bearer ${keys().signingKey}` } }).catch(() => undefined);
  if (!response?.ok) return [];
  return ((await response.json()) as { data: { status: string; output?: any }[] }).data ?? [];
}

const finished = (eventId: string, timeoutMs?: number) =>
  until(`end of the run of ${eventId}`, async () => (await runs(eventId)).find((r) => ["Completed", "Failed", "Cancelled"].includes(r.status)), timeoutMs);

const loadedGeneration = (after: number) =>
  until("a reload", () => {
    const worker = state().worker;
    return worker?.status === "ready" && worker.generation > after ? worker : undefined;
  });

const traced = () => (existsSync(trace) ? readFileSync(trace, "utf8").trim().split("\n") : []);
let seenProcesses: { pid: number; start: string }[] = [];
const service = (s: ReturnType<typeof state>, name: string) => s.services.find((entry) => entry.service === name)!.ref;
const remember = () => {
  const s = state();
  seenProcesses.push(s.daemon, ...s.services.map(({ ref }) => ref), ...s.workers);
};

before(() => {
  if (!enabled) return;
  // tsc emits even when unrelated files have errors.
  try {
    execFileSync("npm", ["run", "--silent", "build"], { cwd: repository, stdio: "pipe" });
  } catch {}
  mkdirSync(workflows, { recursive: true });
  writeFileSync(join(root, "package.json"), "{}");
  writeFileSync(join(workflows, "hello.ts"), hello("Hello"));
});

after(() => {
  if (!enabled) return;
  aio("daemon", "stop");
  rmSync(temporary, { recursive: true, force: true });
});

test("daemon runs, reloads, limits and recovers workflows", { skip: !enabled, timeout: 600_000 }, async () => {
  assert.match(aio("project", "ls").output, /demo-app\s+.*Demo App/);
  assert.equal(aio("daemon", "status").code, 1);

  const start = aio("daemon", "start");
  assert.equal(start.code, 0, start.output);
  assert.match(start.output, /demo-app\/hello/);
  assert.match(start.output, /http:\/\/127\.0\.0\.1:28288/);
  assert.match(aio("daemon", "start").output, /already running/);
  remember();

  const first = await finished(await send("hello", { name: "Ada" }));
  assert.equal(first.status, "Completed", JSON.stringify(first));
  assert.equal(first.output, "Hello Ada!");

  // The run is shown over the graph of its workflow (spec 06.08.01), in the terminal and in the
  // web view, a process of its own next to the daemon (spec 08.03.00).
  assert.match(aio("status").output, /✓ greet\s+run/);
  const webView = spawn(process.execPath, [join(repository, "bin", "aio.js"), "web", "--no-open"], { cwd: root, env: { ...env, AIO_PORT_WEB: "28290" }, stdio: "ignore" });
  try {
    const web = async (path: string) => (await fetch(`http://127.0.0.1:28290${path}`)).json() as Promise<any>;
    await until("the web view", () => web("/api/health").then((h) => h.aio === true, () => false));
    const [listed] = (await web("/api/overview")).runs;
    const shown = await web(`/api/runs/${listed.id}`);
    assert.deepEqual(shown.graph.nodes.map((n: any) => `${n.id}:${n.state}`), ["greet:completed", "agent:completed"]);
  } finally {
    webView.kill();
  }

  // Edit, add a file and a broken one.
  let generation = state().worker!.generation;
  writeFileSync(join(workflows, "hello.ts"), hello("Bonjour"));
  writeFileSync(join(workflows, "others.ts"), others);
  writeFileSync(join(workflows, "broken.ts"), "throw new Error('broken on purpose')");
  const reloaded = await loadedGeneration(generation);
  assert.equal(reloaded.workflows.length, 4, JSON.stringify(reloaded));
  assert.match(aio("daemon", "status").output, /failed to load .*broken\.ts: broken on purpose/);
  assert.equal((await finished(await send("hello", { name: "Ada" }))).output, "Bonjour Ada!");

  const invalid = await finished(await send("hello", {}));
  assert.equal(invalid.status, "Failed");
  assert.match(JSON.stringify(invalid.output), /Invalid workflow input: name is required/);
  const limited = await finished(await send("limited", {}));
  assert.equal(limited.status, "Failed");
  assert.match(JSON.stringify(limited.output), /maximum of 1 agent or script invocations/);
  const timed = await finished(await send("timed", {}));
  assert.equal(timed.status, "Failed", JSON.stringify(timed));
  assert.match(JSON.stringify(timed.output), /exceeded its timeout of 3s/);

  // Removing a file removes its workflows; a reload during a step leaves the run alone.
  generation = state().worker!.generation;
  writeFileSync(join(workflows, "slow.ts"), slow);
  await loadedGeneration(generation);
  const inFlight = await send("slow", {});
  await until("the long step", () => traced().some((l) => l.startsWith("slow:")));
  generation = state().worker!.generation;
  rmSync(join(workflows, "others.ts"));
  rmSync(join(workflows, "broken.ts"));
  assert.equal((await loadedGeneration(generation)).workflows.length, 2);
  const survived = await finished(inFlight);
  assert.equal(survived.status, "Completed", JSON.stringify(survived));
  assert.deepEqual(traced().filter((l) => l.startsWith("slow:")), ["slow:1:Long work"]);
  const removed = await send("limited", {});
  await sleep(3000);
  assert.deepEqual(await runs(removed), []);

  // kill -9 of the daemon and its worker during an agent step: the next start stops the orphans and the step resumes.
  rmSync(trace);
  remember();
  const interrupted = await send("slow", {});
  await until("the long step", () => traced().length === 1);
  const before = state();
  process.kill(before.daemon.pid, "SIGKILL");
  // The worker would otherwise drain its step: a crash takes it down too.
  for (const worker of before.workers) process.kill(worker.pid, "SIGKILL");
  await until("the daemon to die", () => !isAlive(before.daemon));
  assert.equal(isAlive(service(before, "redis")), true);
  const restart = aio("daemon", "start");
  assert.equal(restart.code, 0, restart.output);
  assert.equal(isAlive(service(before, "redis")) || isAlive(service(before, "inngest")), false);
  remember();
  assert.match(readFileSync(join(dataDir, "logs", "daemon.log"), "utf8"), /stopped processes left by a previous daemon/);
  const resumed = await finished(interrupted, 330_000);
  assert.equal(resumed.status, "Completed", JSON.stringify(resumed));
  console.log("resumed with", traced().at(-1));
  assert.match(traced().at(-1)!, /^slow:[2-9]:Note: a previous attempt .* Long work$/);

  remember();
  assert.match(aio("daemon", "stop").output, /aio daemon stopped/);
  assert.equal(state(), undefined);
  assert.deepEqual(seenProcesses.filter(isAlive), []);
  for (const port of Object.values(ports)) assert.equal(await portIsFree(Number(port)), true, `port ${port}`);
});
