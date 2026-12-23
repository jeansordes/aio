// Retention: run log directories are deleted once nothing in them changed for maxAgeDays.
import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { isRealDirectory, runsDir } from "./layout.mts";

export const DEFAULT_RETENTION_DAYS = 14;

/** Latest change of the directory or its entries: appending to a file does not touch the directory. */
async function lastChange(directory: string): Promise<number> {
  let latest = (await lstat(directory)).mtimeMs;
  for (const name of await readdir(directory)) latest = Math.max(latest, (await lstat(join(directory, name))).mtimeMs);
  return latest;
}

/** Returns the names of the removed run directories. Symlinks are never followed or removed. */
export async function pruneRunLogs(
  dataDir: string,
  { maxAgeDays = DEFAULT_RETENTION_DAYS, now = Date.now() }: { maxAgeDays?: number; now?: number } = {},
): Promise<string[]> {
  if (!Number.isFinite(maxAgeDays) || maxAgeDays < 0) throw new RangeError(`Invalid retention in days: ${maxAgeDays}`);
  const root = runsDir(dataDir);
  if (!(await isRealDirectory(root))) return [];
  const limit = now - maxAgeDays * 24 * 60 * 60 * 1000;
  const removed: string[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const directory = join(root, entry.name);
    try {
      if ((await lastChange(directory)) >= limit) continue;
      await rm(directory, { recursive: true, force: true });
      removed.push(entry.name);
    } catch (error) {
      // Another process pruned it first.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return removed;
}
