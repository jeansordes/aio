// Run limits (spec 06.01.01). The handler re-runs from the top on every replay and each memoized
// step result says how many tries it took, so the count is rebuilt from the durable results.
import { NonRetriableError } from "inngest";

export const DEFAULT_MAX_INVOCATIONS = 100;
/** Inngest cancels a run this long after its timeout, if the explicit failure did not happen first. */
export const TIMEOUT_GRACE_SECONDS = 60;

const UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

export function parseDuration(text: string): number {
  const parts = [...text.matchAll(/(\d+)(ms|s|m|h|d|w)/g)];
  const total = parts.reduce((sum, [, n, unit]) => sum + Number(n) * UNITS[unit!]!, 0);
  if (!total || parts.map((p) => p[0]).join("") !== text) {
    throw new Error(`Invalid duration "${text}". Use values such as "90s", "30m", "2h" or "1d12h".`);
  }
  return total;
}

export class LimitError extends NonRetriableError {
  constructor(message: string) {
    super(`aio run limit: ${message}`);
  }
}

export const timeoutError = (timeout: string) => new LimitError(`the run exceeded its timeout of ${timeout}.`);

export const invocationError = (max: number) =>
  new LimitError(`the run reached its maximum of ${max} agent or script invocations (maxInvocations).`);

/** What an invocation step stores: its value and the tries it took. */
export type Invocation<R> = { value: R; tries: number };

/** One counter per handler execution. */
export function createCounter(max: number) {
  let used = 0;
  return {
    get used() {
      return used;
    },
    /** Reserves one invocation before its step is scheduled. */
    reserve(): void {
      if (used + 1 > max) throw invocationError(max);
      used += 1;
    },
    /** Inside the step: retries count too. */
    checkRetry(attempt: number): void {
      if (used + attempt > max) throw invocationError(max);
    },
    /** Adds the retries recorded in a finished step. */
    settle(tries: number): void {
      used += tries - 1;
    },
  };
}
