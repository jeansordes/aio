// Run log retention (spec 06.05.01): pruned when the daemon starts, then once a day.
import { pruneRunLogs } from "../logs/index.mts";

const DAY = 24 * 60 * 60 * 1000;

/** Returns the function that stops the schedule. Failures are logged, never fatal. */
export function scheduleLogPruning(dataDir: string, maxAgeDays: number, log: (message: string) => void, intervalMs = DAY): () => void {
  const prune = async () => {
    try {
      const removed = await pruneRunLogs(dataDir, { maxAgeDays });
      if (removed.length) log(`removed the logs of ${removed.length} run(s) older than ${maxAgeDays} day(s)`);
    } catch (error) {
      log(`could not prune run logs: ${(error as Error).message}`);
    }
  };
  void prune();
  const timer = setInterval(prune, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
