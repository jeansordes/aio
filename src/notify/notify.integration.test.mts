// Notifications on a real daemon and engine. AIO_INTEGRATION=1 node --experimental-strip-types --test <this file>
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isAlive } from "../daemon/proc.mts";
import { readState } from "../daemon/state.mts";
import { portIsFree } from "../adapters/inngest/services/net.mts";
import { APPROVAL_EVENT } from "../events.mts";
import type { Payload } from "./message.mts";

const enabled = process.env.AIO_INTEGRATION === "1";
const repository = fileURLToPath(new URL("../..", import.meta.url));
const temporary = enabled ? realpathSync(mkdtempSync(join(tmpdir(), "aio-notify-it-"))) : "";
const dataDir = join(temporary, "data");
const root = join(temporary, "notified");
const ports = { AIO_PORT_INNGEST: "58288", AIO_PORT_CONNECT_GATEWAY: "58289", AIO_PORT_CONNECT_GATEWAY_GRPC: "55052", AIO_PORT_CONNECT_EXECUTOR_GRPC: "55053", AIO_PORT_REDIS: "56391" };
const env: NodeJS.ProcessEnv = { ...process.env, ...ports, AIO_DATA_DIR: dataDir, XDG_CONFIG_HOME: join(temporary, "config"), AIO_NO_UPDATE_CHECK: "1", AIO_STOP_TIMEOUT_MS: "10000" };

const workflow = `export default (aio: any) => [
  aio.workflow("flow", {}, async ({ approve }: any) => (await approve("ship", { message: "Ship it?", timeout: "5m" })).decision),
  aio.workflow("broken", { input: () => { throw new Error("name is required"); } }, () => 1),
];
`;

const aio = (...args: string[]) => {
  const result = spawnSync(process.execPath, [join(repository, "bin", "aio.js"), ...args], { cwd: root, env, encoding: "utf8", timeout: 200_000 });
  return { code: result.status, output: result.stdout + result.stderr };
};
const state = () => readState(dataDir)!;
const keys = () => JSON.parse(readFileSync(join(dataDir, "keys.json"), "utf8"));
const daemonLog = () => (existsSync(join(dataDir, "logs", "daemon.log")) ? readFileSync(join(dataDir, "logs", "daemon.log"), "utf8") : "");

const received: Payload[] = [];
const server = createServer(async (req, res) => {
  let text = "";
  for await (const chunk of req) text += chunk;
  if (req.url === "/hook") received.push(JSON.parse(text));
  res.writeHead(req.url === "/hook" ? 200 : 500).end();
});

async function until<T>(what: string, probe: () => T, timeoutMs = 30_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}\n${JSON.stringify(received)}\n${daemonLog().slice(-4000)}`);
    await sleep(250);
  }
}

async function send(name: string, data: object): Promise<void> {
  const response = await fetch(`${state().url}/e/${keys().eventKey}`, { method: "POST", body: JSON.stringify({ name, data }) });
  assert.equal(response.status, 200);
}

after(() => {
  if (!enabled) return;
  aio("daemon", "stop");
  server.closeAllConnections();
  server.close();
  rmSync(temporary, { recursive: true, force: true });
});

test("a run notifies started, approval_required, completed and failed", { skip: !enabled, timeout: 300_000 }, async () => {
  try {
    execFileSync("npm", ["run", "--silent", "build"], { cwd: repository, stdio: "pipe" });
  } catch {}
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  mkdirSync(join(root, ".aio", "workflows"), { recursive: true });
  mkdirSync(join(temporary, "config", "aio"), { recursive: true });
  writeFileSync(join(root, "package.json"), "{}");
  writeFileSync(join(root, ".aio", "workflows", "flow.ts"), workflow);
  writeFileSync(join(temporary, "config", "aio", "config.yaml"), `notifications:
  events: [started, paused, completed]
  targets:
    - { name: hook, type: webhook, url: "${url}/hook" }
    - { name: down, type: webhook, url: "${url}/down" }
`);
  assert.match(aio("project", "ls").output, /notified/);
  const start = aio("daemon", "start");
  assert.equal(start.code, 0, start.output);
  const processes = [state().daemon, state().redis!, state().inngest!, ...state().workers];
  const of = (event: string, workflow = "flow") => received.find((p) => p.event === event && p.workflow === workflow);

  await send("aio/run.notified.flow", { secret: "private input" });
  const started = await until("started", () => of("started"));
  const pending = await until("approval_required", () => of("approval_required"));
  assert.equal(pending.project, "notified");
  assert.equal(pending.run, started.run);
  assert.ok(pending.message.includes(`Ship it?\nApprove: aio reply ${started.run} approve --step ship`), pending.message);
  await sleep(3000); // let the run start waiting
  await send(APPROVAL_EVENT, { runId: started.run, stepId: "ship", decision: "approve", by: "it" });
  const completed = await until("completed", () => of("completed"));
  assert.equal(completed.run, started.run);

  await send("aio/run.notified.broken", {});
  const failed = await until("failed", () => of("failed", "broken"));
  assert.match(failed.message, /Invalid workflow input: name is required/);

  await sleep(3000);
  // Nothing twice, nothing about the notifier itself, nothing private.
  assert.deepEqual(received.map((p) => `${p.workflow}:${p.event}`).sort(), ["broken:failed", "broken:started", "flow:approval_required", "flow:completed", "flow:started"]);
  assert.doesNotMatch(JSON.stringify(received), /private input/);
  // The failing target is logged and fails nothing.
  assert.match(daemonLog(), /Notification down \(completed\) failed: HTTP 500\./);

  assert.match(aio("daemon", "stop").output, /aio daemon stopped/);
  assert.deepEqual(processes.filter(isAlive), []);
  for (const port of Object.values(ports)) assert.equal(await portIsFree(Number(port)), true, `port ${port}`);
});
