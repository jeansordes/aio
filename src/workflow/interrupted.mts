// Interrupted step notice (spec 06.01.02). The attempt number covers failures and retries. A marker
// file covers what it may not: a step re-run because the worker or the machine stopped mid-session.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AttemptContext } from "../harness/index.mts";

export const INTERRUPTED_NOTICE =
  "Note: a previous attempt at this task failed or was interrupted and may have modified files. " +
  "Inspect the actual project state before continuing, and preserve the work already completed.";

type Marker = { number: number; harness: string; model: string };

export type Attempt = {
  context: AttemptContext;
  prompt: string;
  /** Call once the session succeeded. */
  done(): void;
};

export function beginAttempt(options: {
  /** Directory of the markers, one per run and step. */
  markers: string;
  runId: string;
  stepId: string;
  attempt: number;
  prompt: string;
  harness: string;
  model: string;
}): Attempt {
  const { markers, runId, stepId, attempt, harness, model } = options;
  const directory = join(markers, encodeURIComponent(runId));
  const file = join(directory, `${encodeURIComponent(stepId).slice(0, 200)}.json`);
  let previous: Marker | undefined;
  try {
    previous = JSON.parse(readFileSync(file, "utf8")) as Marker;
  } catch {
    previous = undefined;
  }
  const number = Math.max(attempt, previous?.number ?? 0) + 1;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify({ number, harness, model } satisfies Marker), { mode: 0o600 });
  const context: AttemptContext =
    number === 1
      ? { number }
      : {
          number,
          interrupted: previous
            ? { reason: "the previous attempt did not finish", harness: previous.harness, model: previous.model }
            : { reason: "the previous attempt failed" },
        };
  return {
    context,
    prompt: context.interrupted ? `${INTERRUPTED_NOTICE}\n\n${options.prompt}` : options.prompt,
    done() {
      rmSync(file, { force: true });
      try {
        // Only succeeds once the run has no other pending step.
        rmSync(directory, { recursive: false });
      } catch {}
    },
  };
}
