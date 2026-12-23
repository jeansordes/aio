// What to do once a profile is exhausted: wait for the reset, or stop with the reason.

export type ExhaustionDecision = { action: "sleep"; until: Date } | { action: "fail"; reason: string };

export type ExhaustionOptions = {
  now?: Date;
  /** Longer waits fail instead; unlimited by default. */
  maxWaitMs?: number;
  /** Shortest wait, so a reset time already passed cannot make a busy loop. */
  minWaitMs?: number;
};

/**
 * Takes a ProfileExhaustedError, or its plain form: a step error loses custom fields when it
 * crosses the engine, so a step returns `{ resetAt: string, message }` instead.
 */
export function decideExhaustion(
  exhausted: { resetAt?: Date | string | undefined; message?: string },
  options: ExhaustionOptions = {},
): ExhaustionDecision {
  const { now = new Date(), maxWaitMs = Infinity, minWaitMs = 60_000 } = options;
  const message = exhausted.message ?? "Profile exhausted";
  const reset = exhausted.resetAt === undefined ? NaN : new Date(exhausted.resetAt).getTime();
  if (Number.isNaN(reset)) return { action: "fail", reason: `${message}. No reset time is known.` };
  const until = new Date(Math.max(reset, now.getTime() + minWaitMs));
  if (until.getTime() - now.getTime() > maxWaitMs) {
    return { action: "fail", reason: `${message}. The limit resets at ${until.toISOString()}, beyond the longest allowed wait.` };
  }
  return { action: "sleep", until };
}
