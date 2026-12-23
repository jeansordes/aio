import assert from "node:assert/strict";
import { type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Inngest } from "inngest";
import { registerProject } from "../projects/registry.mts";
import { loadWorkflows, workflowSignature } from "./load.mts";
import { superviseWorker, type WorkerState } from "./supervisor.mts";

const fakeInngest = () => ({ createFunction: (options: unknown, handler: unknown) => ({ options, handler }) }) as unknown as Inngest.Any;

const temporary = realpathSync(mkdtempSync(join(tmpdir(), "aio-worker-")));
after(() => rmSync(temporary, { recursive: true, force: true }));

function project(name: string, files: Record<string, string>) {
  const root = join(temporary, name);
  mkdirSync(join(root, ".aio", "workflows"), { recursive: true });
  writeFileSync(join(root, "package.json"), '{"type":"commonjs"}');
  for (const [file, text] of Object.entries(files)) writeFileSync(join(root, ".aio", "workflows", file), text);
  return { name, root };
}

const valid = 'import type { AioContext } from "@jeansordes/aio";\nexport default (aio: AioContext) => aio.workflow("one", {}, () => 1);\n';

test("loads every project's TypeScript files and reports the failing ones", async () => {
  const a = project("a", { "one.ts": valid, "broken.ts": "throw new Error('nope')", "types.d.ts": "x", "old.yaml": "version: 2" });
  const b = project("b", { "one.ts": valid, "two.ts": valid, "no-export.ts": "export const x: number = 1" });
  const loaded = await loadWorkflows([a, b], fakeInngest(), join(temporary, "data"));
  assert.deepEqual(loaded.workflows.map((w) => w.id), ["a/one", "b/one"]);
  assert.deepEqual(
    loaded.errors.map((e) => `${e.project}:${e.message.slice(0, 26)}`).sort(),
    ["a:nope", "b:The default export must be", "b:Workflow ID already define"].sort(),
  );
});

test("replaces the worker on change, after the new one is ready", async () => {
  const data = join(temporary, "supervised");
  const watched = project("watched", { "one.ts": valid });
  registerProject(watched.root, data);
  const workers: (ChildProcess & { signals: string[]; pid: number })[] = [];
  const states: WorkerState[] = [];
  const supervisor = superviseWorker({
    dataDir: data,
    env: {},
    pollMs: 20,
    onState: (state) => states.push(state),
    onProcesses: () => {},
    spawnWorker: () => {
      const child = Object.assign(new EventEmitter(), {
        pid: 1000 + workers.length,
        exitCode: null,
        signalCode: null,
        signals: [] as string[],
        kill(signal: string) {
          this.signals.push(signal);
          setImmediate(() => this.emit("exit", null, signal));
          return true;
        },
      }) as any;
      workers.push(child);
      return child;
    },
  });
  const ready = () => workers.at(-1)!.emit("message", { type: "ready", workflows: [], errors: [] });
  ready();
  const before = workflowSignature([watched]);
  writeFileSync(join(watched.root, ".aio", "workflows", "one.ts"), `${valid}// changed\n`);
  assert.notEqual(workflowSignature([watched]), before);
  while (workers.length < 2) await sleep(10);
  assert.deepEqual(workers[0]!.signals, []);
  ready();
  assert.deepEqual(workers[0]!.signals, ["SIGTERM"]);
  assert.equal(states.at(-1)?.generation, 2);

  // A crash is followed by a new worker.
  workers[1]!.emit("exit", 1, null);
  while (workers.length < 3) await sleep(20);
  ready();
  await supervisor.stop(1000);
  assert.deepEqual(workers[2]!.signals, ["SIGTERM"]);
});
