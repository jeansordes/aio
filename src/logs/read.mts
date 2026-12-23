// Reading side, for `aio logs`: list, read and follow the step logs of a run.
import { constants } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isRealDirectory, runLogDir, runsDir, safeName, type LogRecord } from "./layout.mts";

export type StepLogInfo = {
  /** File name inside the run directory. */
  file: string;
  path: string;
  /** Sanitized step id; the start record holds the original one. */
  stepName: string;
  attempt: number;
  size: number;
  modifiedAt: Date;
};

export type FollowedRecord = { file: string; stepName: string; attempt: number; record: LogRecord };

const FILE_NAME = /^(.+)\.(\d+)\.jsonl$/;

async function ignoreMissing<T>(promise: Promise<T>): Promise<T | undefined> {
  try {
    return await promise;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Step logs of a run, oldest modification first. Empty when the run has no logs. */
export async function listRunLogs(dataDir: string, runId: string): Promise<StepLogInfo[]> {
  const directory = runLogDir(dataDir, runId);
  if (!(await isRealDirectory(runsDir(dataDir))) || !(await isRealDirectory(directory))) return [];
  const logs: StepLogInfo[] = [];
  for (const entry of (await ignoreMissing(readdir(directory, { withFileTypes: true }))) ?? []) {
    const match = FILE_NAME.exec(entry.name);
    if (!match || !entry.isFile()) continue;
    const path = join(directory, entry.name);
    const info = await ignoreMissing(stat(path));
    if (!info) continue;
    logs.push({ file: entry.name, path, stepName: match[1]!, attempt: Number(match[2]), size: info.size, modifiedAt: info.mtime });
  }
  return logs.sort((a, b) => a.modifiedAt.getTime() - b.modifiedAt.getTime() || a.file.localeCompare(b.file, "en", { numeric: true }));
}

/** Records of the complete lines after `offset`, and the offset following them. */
async function readFrom(path: string, offset: number): Promise<{ records: LogRecord[]; offset: number }> {
  const handle = await ignoreMissing(open(path, constants.O_RDONLY | constants.O_NOFOLLOW));
  if (!handle) return { records: [], offset };
  try {
    const { size } = await handle.stat();
    if (size < offset) offset = 0;
    const buffer = Buffer.alloc(size - offset);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
    // Stop at the last newline: a line still being written is read next time.
    const end = buffer.subarray(0, bytesRead).lastIndexOf(0x0a) + 1;
    const records: LogRecord[] = [];
    for (const line of buffer.toString("utf8", 0, end).split("\n")) {
      if (!line) continue;
      try {
        records.push(JSON.parse(line) as LogRecord);
      } catch {
        // A line cut short by a crash is not worth losing the rest of the log.
      }
    }
    return { records, offset: offset + end };
  } finally {
    await handle.close();
  }
}

/** Records of one step attempt, the latest attempt by default. Empty when there is none. */
export async function readStepLog(dataDir: string, runId: string, stepId: string, attempt?: number): Promise<LogRecord[]> {
  const stepName = safeName(stepId);
  const attempts = (await listRunLogs(dataDir, runId)).filter((log) => log.stepName === stepName);
  const log = attempt === undefined
    ? attempts.sort((a, b) => b.attempt - a.attempt)[0]
    : attempts.find((candidate) => candidate.attempt === attempt);
  return log ? (await readFrom(log.path, 0)).records : [];
}

/**
 * Yields every record of a run, existing then appended, including from step files created later.
 * The logs do not say when a run is over: iteration ends only when the signal aborts.
 */
export async function* followRunLogs(
  dataDir: string,
  runId: string,
  { signal, pollMs = 200 }: { signal?: AbortSignal; pollMs?: number } = {},
): AsyncGenerator<FollowedRecord, void, void> {
  const offsets = new Map<string, number>();
  while (!signal?.aborted) {
    const batch: FollowedRecord[] = [];
    for (const { file, path, stepName, attempt, size } of await listRunLogs(dataDir, runId)) {
      const offset = offsets.get(file) ?? 0;
      if (size === offset) continue;
      const read = await readFrom(path, offset);
      offsets.set(file, read.offset);
      for (const record of read.records) batch.push({ file, stepName, attempt, record });
    }
    // Interleave parallel steps chronologically; the sort is stable within a file.
    batch.sort((a, b) => String(a.record.ts).localeCompare(String(b.record.ts)));
    for (const entry of batch) {
      if (signal?.aborted) return;
      yield entry;
    }
    try {
      await delay(pollMs, undefined, { signal });
    } catch (error) {
      if (!signal?.aborted) throw error;
    }
  }
}
