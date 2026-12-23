import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { stopProcessGroup } from "./process.mts";

/** Running, and not merely a zombie waiting to be reaped. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  return true;
}

/** A detached child that spawns a grandchild and prints its pid once both are ready. */
async function family(ignoreSigterm: "none" | "both" | "grandchild") {
  const ignore = "process.on('SIGTERM', () => {});";
  const grandchild = `${ignoreSigterm === "none" ? "" : ignore} console.log('ready'); setInterval(() => {}, 1000);`;
  const script = `
    ${ignoreSigterm === "both" ? ignore : ""}
    const g = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: ['ignore', 'pipe', 'ignore'] });
    g.stdout.once('data', () => console.log(g.pid));
    setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ["-e", script], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  const [chunk] = await once(child.stdout!, "data");
  return { child, grandchild: Number(String(chunk)) };
}

async function gone(pid: number) {
  for (let i = 0; i < 100 && alive(pid); i++) await delay(10);
  return !alive(pid);
}

for (const mode of ["none", "both", "grandchild"] as const) {
  test(`stops child and grandchild (ignoring SIGTERM: ${mode})`, { skip: process.platform === "win32", timeout: 10_000 }, async (t) => {
    const { child, grandchild } = await family(mode);
    t.after(() => {
      try { process.kill(-child.pid!, "SIGKILL"); } catch { /* already gone */ }
    });
    assert.ok(alive(child.pid!) && alive(grandchild));
    await stopProcessGroup(child, { graceMs: 200 });
    assert.ok(await gone(child.pid!), "child survived");
    assert.ok(await gone(grandchild), "grandchild survived");
    await stopProcessGroup(child); // already stopped: resolves
  });
}
