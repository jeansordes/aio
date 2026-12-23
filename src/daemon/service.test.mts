import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { installService, renderLaunchdPlist, renderSystemdUnit, serviceEnv } from "./service.mts";
import { portsFromEnv } from "./settings.mts";

const home = mkdtempSync(join(tmpdir(), "aio-service-"));
after(() => rmSync(home, { recursive: true, force: true }));

const definition = {
  command: ["/opt/node 22/node", "/opt/aio/bin/aio.js", "daemon", "run"],
  env: { PATH: "/usr/bin:/a b", AIO_DATA_DIR: "/d/<100%>" },
  stopTimeoutMs: 30_000,
  logFile: "/d/logs/daemon.log",
};

test("renders a systemd unit that signals the daemon only", () => {
  const unit = renderSystemdUnit(definition);
  assert.match(unit, /ExecStart="\/opt\/node 22\/node" "\/opt\/aio\/bin\/aio\.js" "daemon" "run"\n/);
  assert.match(unit, /Environment="AIO_DATA_DIR=\/d\/<100%%>"/);
  assert.match(unit, /KillMode=mixed\nTimeoutStopSec=60\n/);
  assert.match(unit, /WantedBy=default\.target/);
});

test("renders a launchd agent with escaped values", () => {
  const plist = renderLaunchdPlist(definition);
  assert.match(plist, /<string>\/d\/&lt;100%&gt;<\/string>/);
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
});

test("install writes the file for the platform without enabling it", () => {
  const env = { PATH: "/usr/bin", AIO_PORT_REDIS: "26000", SECRET: "no" };
  assert.deepEqual(serviceEnv(env), { PATH: "/usr/bin", AIO_PORT_REDIS: "26000" });
  const linux = installService({ dataDir: join(home, "data"), env, platform: "linux", home });
  assert.equal(linux.file, join(home, ".config", "systemd", "user", "aio.service"));
  assert.match(readFileSync(linux.file, "utf8"), /bin\/aio\.js" "daemon" "run"/);
  assert.match(linux.instructions.join("\n"), /systemctl --user enable --now aio\.service/);
  const mac = installService({ dataDir: join(home, "data"), env, platform: "darwin", home });
  assert.match(mac.file, /Library\/LaunchAgents\/com\.github\.jeansordes\.aio\.plist$/);
});

test("ports come from the environment", () => {
  assert.deepEqual(portsFromEnv({ AIO_PORT_INNGEST: "28288" }), { inngest: 28288 });
  assert.throws(() => portsFromEnv({ AIO_PORT_REDIS: "abc" }), /AIO_PORT_REDIS/);
});
