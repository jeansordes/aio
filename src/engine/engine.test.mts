import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { resolveBinaries } from "./binaries.mts";
import { inngestArgs, redisArgs, resolveConfig, type EnginePorts } from "./config.mts";
import { startEngine } from "./engine.mts";
import { ensureKeys } from "./keys.mts";
import { redisPing } from "./net.mts";

const root = mkdtempSync(join(tmpdir(), "aio-engine-unit-"));
after(() => rmSync(root, { recursive: true, force: true }));
const tempDir = () => mkdtempSync(join(root, "t-"));

function script(body: string): string {
  const path = join(tempDir(), "fake");
  writeFileSync(path, `#!${process.execPath}\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

const fakeRedis = () =>
  script(`const port = +process.argv[process.argv.indexOf("--port") + 1];
require("node:net").createServer((s) => s.on("data", () => s.end("+OK\\r\\n+PONG\\r\\n"))).listen(port, "127.0.0.1");`);

const listen = (server: Server) =>
  new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));

async function freePorts(): Promise<EnginePorts> {
  const servers = Array.from({ length: 5 }, () => createServer());
  const [inngest, connectGateway, connectGatewayGrpc, connectExecutorGrpc, redis] = (await Promise.all(
    servers.map(listen),
  )) as [number, number, number, number, number];
  await Promise.all(servers.map((s) => new Promise((resolve) => s.close(resolve))));
  return { inngest, connectGateway, connectGatewayGrpc, connectExecutorGrpc, redis };
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("arguments", () => {
  test("defaults bind to loopback with a private Redis port", () => {
    const config = resolveConfig({ dataDir: "/data" });
    assert.deepEqual(redisArgs(config), [
      "-", "--port", "6391", "--bind", "127.0.0.1", "--dir", "/data/redis",
      "--appendonly", "yes", "--appendfsync", "everysec", "--save", "",
    ]);
    assert.deepEqual(inngestArgs(config), [
      "start", "--host", "127.0.0.1", "--port", "8288", "--connect-gateway-port", "8289",
      "--connect-gateway-grpc-port", "50052", "--connect-executor-grpc-port", "50053", "--sqlite-dir", "/data/inngest",
    ]);
  });

  test("ports and host are configurable", () => {
    const config = resolveConfig({ host: "10.0.0.1", ports: { inngest: 1234 } });
    assert.ok(inngestArgs(config).join(" ").includes("--host 10.0.0.1 --port 1234 --connect-gateway-port 8289"));
    assert.equal(redisArgs(config)[4], "127.0.0.1");
  });
});

describe("keys", () => {
  test("are generated once with owner-only permissions", () => {
    const dir = join(tempDir(), "data");
    const keys = ensureKeys(dir);
    assert.match(keys.eventKey, /^[0-9a-f]{64}$/);
    assert.match(keys.signingKey, /^[0-9a-f]{64}$/);
    assert.match(keys.redisPassword, /^[0-9a-f]{64}$/);
    assert.equal(new Set(Object.values(keys)).size, 3);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(statSync(join(dir, "keys.json")).mode & 0o777, 0o600);
    chmodSync(join(dir, "keys.json"), 0o644);
    assert.deepEqual(ensureKeys(dir), keys);
    assert.equal(statSync(join(dir, "keys.json")).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(dir), ["keys.json"]);
  });

  test("an existing file without a Redis password gets one and keeps its keys", () => {
    const dir = tempDir();
    const old = { eventKey: "ab".repeat(32), signingKey: "cd".repeat(32) };
    writeFileSync(join(dir, "keys.json"), JSON.stringify(old), { mode: 0o644 });
    const keys = ensureKeys(dir);
    assert.deepEqual({ eventKey: keys.eventKey, signingKey: keys.signingKey }, old);
    assert.match(keys.redisPassword, /^[0-9a-f]{64}$/);
    assert.deepEqual(ensureKeys(dir), keys);
    assert.equal(statSync(join(dir, "keys.json")).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(dir), ["keys.json"]);
  });

  test("a corrupt file is reported, not overwritten", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "keys.json"), "nope");
    assert.throws(() => ensureKeys(dir), /Invalid engine keys/);
    assert.equal(readFileSync(join(dir, "keys.json"), "utf8"), "nope");
  });
});

describe("binaries", () => {
  test("missing redis-server explains how to install it", () => {
    assert.throws(() => resolveBinaries({}, { PATH: tempDir() }), /redis-server not found in PATH\. .*apt install.*brew install/s);
    assert.throws(() => resolveBinaries({ redisPath: "/nope/redis-server" }), /not found at \/nope\/redis-server/);
  });

  test("missing Inngest binary asks to reinstall aio", () => {
    assert.throws(() => resolveBinaries({ redisPath: process.execPath, inngestPath: "/nope/inngest" }), /Reinstall aio/);
  });

  test("uses configured paths and finds the bundled Inngest", () => {
    const found = resolveBinaries({ redisPath: process.execPath });
    assert.equal(found.redis, process.execPath);
    assert.match(found.inngest, /inngest-cli.*bin.inngest/);
  });
});

describe("redisPing", () => {
  test("authenticates, then accepts only +PONG", async () => {
    for (const [reply, expected] of [
      ["+OK\r\n+PONG\r\n", true],
      ["+OK\r\n-LOADING Redis is loading\r\n", false],
      ["-WRONGPASS invalid\r\n-NOAUTH Authentication required.\r\n", false],
    ] as const) {
      let received = "";
      const server = createServer((socket) => socket.on("data", (data) => {
        received += data;
        socket.end(reply);
      }));
      const port = await listen(server);
      assert.equal(await redisPing(port, "secret"), expected);
      assert.equal(received, "*2\r\n$4\r\nAUTH\r\n$6\r\nsecret\r\n*1\r\n$4\r\nPING\r\n");
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test("is false when nothing answers", async () => {
    const server = createServer((socket) => socket.resume());
    const port = await listen(server);
    assert.equal(await redisPing(port, "secret", "127.0.0.1", 50), false);
    await new Promise((resolve) => server.close(resolve));
    assert.equal(await redisPing(port, "secret"), false);
  });
});

describe("startEngine", () => {
  test("fails fast with the log tail when Redis exits", async () => {
    const redisPath = script(`console.error("bad redis config"); process.exit(3);`);
    await assert.rejects(
      startEngine({ dataDir: tempDir(), ports: await freePorts(), redisPath, inngestPath: redisPath }),
      /redis exited during startup with code 3 [\s\S]*bad redis config/,
    );
  });

  test("stops Redis when Inngest exits during startup", async () => {
    const dataDir = tempDir();
    const ports = await freePorts();
    const inngestPath = script(`console.error("cannot open database"); process.exit(1);`);
    await assert.rejects(
      startEngine({ dataDir, ports, redisPath: fakeRedis(), inngestPath }),
      /inngest exited during startup[\s\S]*cannot open database/,
    );
    assert.equal(await redisPing(ports.redis, ensureKeys(dataDir).redisPassword), false);
  });

  test("reports a taken port", async () => {
    const server = createServer();
    const redis = await listen(server);
    await assert.rejects(
      startEngine({ dataDir: tempDir(), ports: { ...(await freePorts()), redis }, redisPath: fakeRedis() }),
      new RegExp(`Port ${redis} \\(redis\\) is already in use`),
    );
    await new Promise((resolve) => server.close(resolve));
  });

  test("returns the client environment and escalates to SIGKILL on stop", async () => {
    const dataDir = tempDir();
    const ports = await freePorts();
    const inngestPath = script(`process.on("SIGTERM", () => {});
require("node:fs").writeFileSync("seen.json", JSON.stringify({ argv: process.argv, key: process.env.INNGEST_SIGNING_KEY, redis: process.env.INNGEST_REDIS_URI }));
require("node:http").createServer((q, r) => r.end("ok")).listen(+process.argv[process.argv.indexOf("--port") + 1], "127.0.0.1");`);
    const engine = await startEngine({ dataDir, ports, redisPath: fakeRedis(), inngestPath });
    try {
      const env = engine.clientEnv();
      assert.equal(env.INNGEST_DEV, "0");
      assert.equal(env.INNGEST_BASE_URL, `http://127.0.0.1:${ports.inngest}`);
      assert.equal(env.INNGEST_CONNECT_GATEWAY_URL, `ws://127.0.0.1:${ports.connectGateway}/v0/connect`);
      assert.equal(env.INNGEST_SIGNING_KEY, ensureKeys(dataDir).signingKey);
      const seen = JSON.parse(readFileSync(join(dataDir, "inngest", "seen.json"), "utf8"));
      assert.equal(seen.key, env.INNGEST_SIGNING_KEY);
      assert.equal(seen.redis, `redis://:${ensureKeys(dataDir).redisPassword}@127.0.0.1:${ports.redis}`);
      assert.ok(!seen.argv.join(" ").includes(env.INNGEST_SIGNING_KEY));
      assert.equal(statSync(join(dataDir, "logs", "inngest.log")).mode & 0o777, 0o600);
    } finally {
      await engine.stop({ timeoutMs: 200 });
    }
    assert.ok(!alive(engine.pids.redis) && !alive(engine.pids.inngest));
  });
});
