// Engine isolation (specs 07.02.00, 07.02.01).
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { isolationLines } from "../../daemon/control.mts";
import { isolationMode, namespaceSupport, startIsolated } from "./isolation.mts";
import { portIsFree, relay } from "./services/net.mts";

const temporary = mkdtempSync(join(tmpdir(), "aio-iso-"));
after(() => rmSync(temporary, { recursive: true, force: true }));

test("reads the isolation mode", () => {
  assert.equal(isolationMode({}), "auto");
  assert.equal(isolationMode({ AIO_ENGINE_ISOLATION: "required" }), "required");
  assert.equal(isolationMode({ AIO_ENGINE_ISOLATION: "off" }), "off");
  assert.throws(() => isolationMode({ AIO_ENGINE_ISOLATION: "yes" }), /auto, required or off/);
});

test("detects when no namespace can be created", () => {
  assert.deepEqual(namespaceSupport({}, "darwin"), { ok: false, reason: "no network namespace on darwin" });
  assert.match((namespaceSupport({ AIO_BWRAP_PATH: join(temporary, "missing") }, "linux") as any).reason, /not installed/);
  const failing = join(temporary, "bwrap-fails");
  writeFileSync(failing, "#!/bin/sh\nexit 1\n");
  chmodSync(failing, 0o755);
  assert.match((namespaceSupport({ AIO_BWRAP_PATH: failing, PATH: process.env.PATH }, "linux") as any).reason, /cannot create a network namespace/);
});

test("status reports the isolation and warns about exposed ports", () => {
  assert.deepEqual(isolationLines(undefined), []);
  assert.match(isolationLines({ mode: "namespace", exposedPorts: [] }).join("\n"), /private network namespace/);
  const none = isolationLines({ mode: "none", reason: "bubblewrap (bwrap) is not installed", exposedPorts: [8289, 50052] }).join("\n");
  assert.match(none, /none \(bubblewrap \(bwrap\) is not installed\)/);
  assert.match(none, /ports 8289, 50052 listen on every interface/);
});

test("relays TCP to a private Unix socket and back", async () => {
  const echo = createServer((socket) => socket.pipe(socket));
  const path = join(temporary, "echo.sock");
  await new Promise<void>((resolve) => echo.listen(path, resolve));
  const front = await relay({ host: "127.0.0.1", port: 0 }, { path });
  const back = join(temporary, "front.sock");
  const inner = await relay({ path: back }, { host: "127.0.0.1", port: (front.server.address() as any).port });
  assert.equal(statSync(back).mode & 0o777, 0o600);
  after(() => echo.close());
  const reply = await new Promise<string>((resolve, reject) => {
    const socket = connect(back, () => socket.end("ping"));
    let text = "";
    socket.on("data", (chunk) => (text += chunk));
    socket.on("close", () => resolve(text));
    socket.on("error", reject);
  });
  assert.equal(reply, "ping");
  await inner.close();
  await front.close();
  echo.close();
});

// Real bubblewrap, Redis and Inngest: AIO_INTEGRATION=1.
const skip = process.env.AIO_INTEGRATION === "1" && namespaceSupport().ok ? false : "set AIO_INTEGRATION=1 (needs bwrap)";
test("only the API and the gateway are reachable from the host", { skip, timeout: 180_000 }, async () => {
  const ports = { inngest: 19288, connectGateway: 19289, connectGatewayGrpc: 19052, connectExecutorGrpc: 19053, redis: 19391 };
  const support = namespaceSupport();
  assert.ok(support.ok);
  const engine = await startIsolated({ dataDir: join(temporary, "data"), ports }, support.bwrap);
  try {
    assert.equal(engine.isolation.mode, "namespace");
    assert.ok((await fetch(`${engine.url}/health`)).ok);
    for (const port of [ports.connectGatewayGrpc, ports.connectExecutorGrpc, ports.redis]) {
      assert.ok(await portIsFree(port), `port ${port} must not be bound on the host`);
    }
    assert.ok(!(await portIsFree(ports.connectGateway, "127.0.0.1")));
  } finally {
    await engine.stop();
  }
  assert.ok(await portIsFree(ports.inngest, "127.0.0.1"));
});
