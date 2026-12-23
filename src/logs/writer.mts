// Wraps a harness so each run is recorded. Logging never changes the outcome of a run.
import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants, fchmodSync, lstatSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Harness, HarnessError, type RunOptions } from "../harness/contract.mts";
import { runLogDir, runsDir, stepFileName, type EndRecord, type StartRecord, type StepLogRef } from "./layout.mts";

export type EventLogOptions = StepLogRef & {
  dataDir: string;
  project?: string;
  workflow?: string;
};

/** Creates or checks an owner-only directory; refuses symlinks. */
function privateDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (!lstatSync(path).isDirectory()) throw new Error(`Not a directory: ${path}`);
  chmodSync(path, 0o700);
}

function openLog(dataDir: string, runId: string, file: string): number {
  // The data directory is shared with the engine: create it private, leave an existing one alone.
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  privateDirectory(runsDir(dataDir));
  const directory = runLogDir(dataDir, runId);
  privateDirectory(directory);
  // Append: a profile fallback may run several harnesses in the same step attempt.
  const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW;
  const fd = openSync(join(directory, file), flags, 0o600);
  fchmodSync(fd, 0o600);
  return fd;
}

export function withEventLog(harness: Harness, log: EventLogOptions): Harness {
  const { dataDir, runId, stepId, attempt, project, workflow } = log;
  const file = stepFileName(stepId, attempt);
  let reported = false;
  const report = (error: unknown) => {
    if (reported) return;
    reported = true;
    const reason = error instanceof Error ? error.message : String(error);
    process.stderr.write(`aio: event log for run ${runId}, step ${stepId} is incomplete: ${reason}\n`);
  };

  return {
    id: harness.id,
    async run(options: RunOptions) {
      const started = Date.now();
      let fd: number | undefined;
      try {
        fd = openLog(dataDir, runId, file);
      } catch (error) {
        report(error);
      }
      const write = (record: object) => {
        if (fd === undefined) return;
        try {
          writeFileSync(fd, `${JSON.stringify({ ts: new Date().toISOString(), ...record })}\n`);
        } catch (error) {
          report(error);
        }
      };
      const end = (record: object) => write({ type: "end", durationMs: Date.now() - started, ...record });

      try {
        const start: Omit<StartRecord, "ts"> = {
          type: "start", runId, stepId, attempt, project, workflow,
          harness: harness.id, model: options.model, permissionMode: options.permissionMode, cwd: options.cwd,
          prompt: options.prompt,
          promptSha256: createHash("sha256").update(options.prompt).digest("hex"),
          promptLength: options.prompt.length,
          outputSchema: options.outputSchema,
          attemptContext: options.attempt,
        };
        write(start);
        const result = await harness.run({
          ...options,
          onEvent(event) {
            write(event);
            options.onEvent?.(event);
          },
        });
        const { text, output, toolsUsed, usage, eventCounts } = result;
        end({ outcome: "success", text, output, toolsUsed, usage, eventCounts } satisfies Partial<EndRecord>);
        return result;
      } catch (error) {
        const known = error instanceof HarnessError ? error : undefined;
        const message = error instanceof Error ? error.message : String(error);
        end({
          outcome: "error",
          error: {
            classification: known?.classification ?? "unknown",
            message,
            diagnostic: known?.diagnostic ?? message,
            resetAt: known?.resetAt,
          },
        });
        throw error;
      } finally {
        if (fd !== undefined) {
          try {
            closeSync(fd);
          } catch (error) {
            report(error);
          }
        }
      }
    },
  };
}
