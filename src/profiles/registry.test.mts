import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createHarnessRegistry, isExecutable } from "./registry.mts";

const bin = mkdtempSync(join(tmpdir(), "aio-registry-"));
after(() => rmSync(bin, { recursive: true, force: true }));
for (const name of ["claude", "codex", "plain"]) writeFileSync(join(bin, name), "#!/bin/sh\n");
for (const name of ["claude", "codex"]) chmodSync(join(bin, name), 0o755);

test("looks commands up on PATH or as files", { skip: process.platform === "win32" }, () => {
  const env = { PATH: bin };
  assert.equal(isExecutable("claude", env), true);
  assert.equal(isExecutable("plain", env), false);
  assert.equal(isExecutable("missing", env), false);
  assert.equal(isExecutable("./claude", {}, bin), true);
});

test("claude and codex availability follows their executable settings", { skip: process.platform === "win32" }, () => {
  const available = (options: Parameters<typeof createHarnessRegistry>[0], id: string) =>
    createHarnessRegistry(options).get(id)!.available(bin);
  assert.equal(available({ claude: { env: { PATH: bin } } }, "claude"), true);
  assert.equal(available({ claude: { env: { PATH: "" } } }, "claude"), false);
  assert.equal(available({ claude: { executable: join(bin, "missing"), env: { PATH: bin } } }, "claude"), false);
  assert.equal(available({ codex: { codexPath: join(bin, "codex"), env: {} } }, "codex"), true);
  assert.equal(available({ codex: { env: { AIO_CODEX_BIN: join(bin, "missing"), PATH: bin } } }, "codex"), false);
  assert.equal(available({ codex: { env: { AIO_CODEX_BIN: "codex", PATH: bin } } }, "codex"), true);
});

test("registers custom harnesses", () => {
  const registry = createHarnessRegistry();
  assert.deepEqual(registry.ids(), ["claude", "codex"]);
  assert.equal(registry.get("claude")!.create().id, "claude");
  assert.equal(registry.get("codex")!.create().id, "codex");
  registry.register("custom", { create: () => registry.get("claude")!.create(), available: () => true });
  assert.deepEqual(registry.ids(), ["claude", "codex", "custom"]);
});
