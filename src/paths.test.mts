import { test } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { configDir, dataDir } from "./paths.mts";

test("XDG directories honor absolute values and ignore relative ones", () => {
  assert.equal(configDir({ XDG_CONFIG_HOME: "/x/cfg" }), "/x/cfg/aio");
  assert.equal(configDir({ XDG_CONFIG_HOME: "rel" }), `${homedir()}/.config/aio`);
  assert.equal(dataDir({ XDG_DATA_HOME: "/x/data" }), "/x/data/aio");
  assert.equal(dataDir({}), `${homedir()}/.local/share/aio`);
  assert.equal(dataDir({ AIO_DATA_DIR: "/tmp/aio-test" }), "/tmp/aio-test");
});
