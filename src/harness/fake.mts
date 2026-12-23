// Scripted harness for tests: no process, no network.
import { setTimeout as delay } from "node:timers/promises";
import { createCollector } from "./collector.mts";
import { toHarnessError } from "./classify.mts";
import type { Harness, HarnessEvent, RunOptions } from "./contract.mts";

export type FakeScript = {
  events?: HarnessEvent[];
  /** Final text; defaults to the last assistant message. */
  text?: string;
  output?: unknown;
  /** Thrown after the events; anything but a HarnessError is classified like a provider error. */
  error?: unknown;
  /** Pause before each event and before finishing. */
  delayMs?: number;
  /** Never finishes on its own: only abort ends the run. */
  hang?: boolean;
};

export type FakeHarness = Harness & {
  /** Options of every run, in order. */
  readonly runs: RunOptions[];
};

export function createFakeHarness(
  script: FakeScript | ((options: RunOptions, run: number) => FakeScript) = {},
  id = "fake",
): FakeHarness {
  const runs: RunOptions[] = [];
  return {
    id,
    runs,
    async run(options) {
      runs.push(options);
      const { signal } = options;
      try {
        const step = typeof script === "function" ? script(options, runs.length - 1) : script;
        const collector = createCollector(id, options);
        const pause = async (ms: number) => {
          if (ms) await delay(ms, undefined, { signal });
          signal?.throwIfAborted();
        };
        for (const event of step.events ?? []) {
          await pause(step.delayMs ?? 0);
          collector.emit(event);
        }
        await pause(step.delayMs ?? 0);
        while (step.hang) await pause(60_000);
        if (step.error !== undefined) throw step.error;
        return collector.finish({ text: step.text, output: step.output });
      } catch (error) {
        throw toHarnessError(error, { harness: id, signal });
      }
    },
  };
}
