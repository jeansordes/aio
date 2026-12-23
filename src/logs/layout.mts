// Where agent event logs live: <dataDir>/runs/<runId>/<stepId>.<attempt>.jsonl
import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import type { HarnessEvent, HarnessResult, PermissionMode, AttemptContext, FailureClassification, JsonSchema, TokenUsage } from "../harness/contract.mts";

export type StepLogRef = {
  runId: string;
  stepId: string;
  /** 1-based, like AttemptContext.number. */
  attempt: number;
};

export type StartRecord = StepLogRef & {
  ts: string;
  type: "start";
  project?: string;
  workflow?: string;
  harness: string;
  model: string;
  permissionMode: PermissionMode;
  cwd: string;
  prompt: string;
  promptSha256: string;
  promptLength: number;
  outputSchema?: JsonSchema;
  attemptContext?: AttemptContext;
};

export type EndRecord = {
  ts: string;
  type: "end";
  durationMs: number;
} & (
  | {
      outcome: "success";
      text: string;
      output?: unknown;
      toolsUsed: string[];
      usage?: TokenUsage;
      eventCounts: HarnessResult["eventCounts"];
    }
  | {
      outcome: "error";
      error: { classification: FailureClassification; message: string; diagnostic: string; resetAt?: string };
    }
);

export type EventRecord = HarnessEvent & { ts: string };

export type LogRecord = StartRecord | EventRecord | EndRecord;

const MAX_NAME = 80;

/** File name for an id. Ids that need rewriting get a hash suffix so they cannot collide. */
export function safeName(id: string): string {
  const safe = id.replace(/[^A-Za-z0-9_.-]/g, "_").replace(/^\./, "_").slice(0, MAX_NAME);
  if (safe === id && safe !== "") return safe;
  return `${safe}-${createHash("sha256").update(id).digest("hex").slice(0, 8)}`;
}

export function runsDir(dataDir: string): string {
  return join(dataDir, "runs");
}

export function runLogDir(dataDir: string, runId: string): string {
  return join(runsDir(dataDir), safeName(runId));
}

export function stepFileName(stepId: string, attempt: number): string {
  if (!Number.isSafeInteger(attempt) || attempt < 0) throw new RangeError(`Invalid attempt number: ${attempt}`);
  return `${safeName(stepId)}.${attempt}.jsonl`;
}

/** Path of a step log, relative to the data directory. */
export function stepLogPath(ref: StepLogRef): string {
  return join("runs", safeName(ref.runId), stepFileName(ref.stepId, ref.attempt));
}

/** True for a real directory; a symlink is refused so logs never leave the data directory. */
export async function isRealDirectory(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
