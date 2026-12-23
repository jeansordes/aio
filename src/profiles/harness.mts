// Ordered profile fallback (spec 06.03.00): a Harness that tries the entries of a profile in order.
//
// - quota, rate_limit and model_unavailable try the next entry, and exclude the failed pair.
// - cancelled, not_signed_in, invalid_output and unknown stop. not_signed_in is not a fallback
//   reason in the spec: it needs the user, and moving on silently would hide a broken sign-in and
//   spend another subscription.
// - The execution window is the life of the instance, or until reset(). A pair whose limit has a
//   known reset time comes back once that time has passed, so a caller can sleep and retry.
import { toHarnessError } from "../harness/classify.mts";
import {
  type FailureClassification, type Harness, HarnessError, type HarnessErrorDetails, type HarnessResult, type RunOptions,
} from "../harness/contract.mts";
import { INTERRUPTED_NOTICE } from "../workflow/interrupted.mts";
import {
  type LoadedProfiles, ProfileConfigError, type ProfileEntry, unsupportedHarness, validateProfiles,
} from "./config.mts";
import type { HarnessRegistry } from "./registry.mts";

/** JSON-serializable, so it can be part of a step's output. */
export type ProfileAttempt = {
  profile: string;
  /** 1-based position in the profile, as in v2. */
  entry: number;
  harness: string;
  /** Requested model. */
  model: string;
  /** "unavailable": executable missing or unsupported harness. "excluded": the pair already failed in this window. */
  outcome: "success" | "failed" | "unavailable" | "excluded";
  classification?: FailureClassification;
  reason?: string;
  /** ISO 8601. */
  resetAt?: string;
  durationMs: number;
};

export type ProfileResult = HarnessResult & { attempts: ProfileAttempt[] };

/** Every error thrown by a profile harness carries the attempts made. */
export type ProfileError = HarnessError & { attempts: ProfileAttempt[] };

export type ProfileHarness = Harness & {
  run(options: RunOptions): Promise<ProfileResult>;
  /** Forgets the excluded pairs: every entry is tried again. */
  reset(): void;
};

/** No entry can run until a usage or rate limit resets. */
export class ProfileExhaustedError extends HarnessError {
  readonly profile: string;
  /** Kept as data: resetAt is the earliest one known across the limited entries. */
  readonly attempts: ProfileAttempt[];

  constructor(
    profile: string,
    classification: FailureClassification,
    message: string,
    attempts: ProfileAttempt[],
    details: HarnessErrorDetails = {},
  ) {
    super(classification, message, details);
    this.name = "ProfileExhaustedError";
    this.profile = profile;
    this.attempts = attempts;
  }
}

export type ProfileHarnessOptions = {
  /** From loadProfiles(). */
  profiles: Pick<LoadedProfiles, "file" | "profiles">;
  registry: HarnessRegistry;
  now?: () => Date;
  /** Called once per entry considered, in order, as soon as its outcome is known. */
  onAttempt?: (attempt: ProfileAttempt) => void;
};

type Exclusion = { classification: FailureClassification; reason: string; resetAt?: Date };

const FALLBACK = new Set<FailureClassification>(["quota", "rate_limit", "model_unavailable"]);
const isLimit = (classification: FailureClassification | undefined) =>
  classification === "quota" || classification === "rate_limit";

/** `options.model` is ignored: each entry names its own. */
export function createProfileHarness(profileName: string, options: ProfileHarnessOptions): ProfileHarness {
  const { registry, onAttempt, now = () => new Date() } = options;
  const { file, profiles } = options.profiles;
  if (!Object.hasOwn(profiles, profileName)) {
    throw new ProfileConfigError(
      `Missing model profile: ${profileName}. Add it under "profiles" (defined: ${Object.keys(profiles).join(", ") || "none"}).`,
      file,
    );
  }
  const entries: ProfileEntry[] = validateProfiles({ profiles: { [profileName]: profiles[profileName] } }, file)[profileName]!;
  const id = `profile:${profileName}`;
  const excluded = new Map<string, Exclusion>();

  return {
    id,
    reset: () => excluded.clear(),
    async run(run) {
      const { signal } = run;
      const attempts: ProfileAttempt[] = [];
      /** Limits and missing models met by this run, or remembered from the window. */
      const failures: (Exclusion & { harness: string })[] = [];
      let interrupted: NonNullable<RunOptions["attempt"]>["interrupted"];

      const record = (attempt: ProfileAttempt) => {
        attempts.push(attempt);
        onAttempt?.({ ...attempt });
      };
      const withAttempts = (error: HarnessError): ProfileError => Object.assign(error, { attempts });
      const checkCancelled = () => {
        if (signal?.aborted) {
          throw withAttempts(new HarnessError("cancelled", "Harness run cancelled", { harness: id }));
        }
      };

      for (const [index, { harness, model }] of entries.entries()) {
        checkCancelled();
        const base = { profile: profileName, entry: index + 1, harness, model };
        const key = JSON.stringify([harness, model]);

        const exclusion = excluded.get(key);
        if (exclusion?.resetAt && exclusion.resetAt <= now()) excluded.delete(key);
        else if (exclusion) {
          failures.push({ ...exclusion, harness });
          record({ ...base, outcome: "excluded", ...failureFields(exclusion), durationMs: 0 });
          continue;
        }

        const provider = registry.get(harness);
        if (!provider?.available(run.cwd)) {
          const reason = provider ? "executable unavailable" : unsupportedHarness(harness);
          record({ ...base, outcome: "unavailable", reason, durationMs: 0 });
          continue;
        }

        const started = Date.now();
        try {
          const result = await provider.create().run(entryOptions(run, model, interrupted));
          record({ ...base, outcome: "success", durationMs: Date.now() - started });
          return { ...result, attempts };
        } catch (thrown) {
          const error = toHarnessError(thrown, { harness, ...(signal && { signal }) });
          const failure: Exclusion = {
            classification: signal?.aborted ? "cancelled" : error.classification,
            reason: error.message,
            ...(error.resetAt && { resetAt: error.resetAt }),
          };
          record({ ...base, outcome: "failed", ...failureFields(failure), durationMs: Date.now() - started });
          checkCancelled();
          if (!FALLBACK.has(error.classification)) throw withAttempts(error);
          excluded.set(key, failure);
          failures.push({ ...failure, harness });
          // A session that started in edit mode may have written before it failed, reported or not.
          if (run.permissionMode === "edit") {
            interrupted = { reason: `the previous agent attempt stopped: ${error.message}`, harness, model };
          }
        }
      }

      checkCancelled();
      throw exhausted(profileName, id, file, registry.ids(), attempts, failures);
    },
  };
}

function entryOptions(run: RunOptions, model: string, interrupted: NonNullable<RunOptions["attempt"]>["interrupted"]): RunOptions {
  if (!interrupted) return { ...run, model };
  return {
    ...run,
    model,
    prompt: run.prompt.includes(INTERRUPTED_NOTICE) ? run.prompt : `${INTERRUPTED_NOTICE}\n\n${run.prompt}`,
    attempt: { number: run.attempt?.number ?? 1, interrupted },
  };
}

function failureFields({ classification, reason, resetAt }: Exclusion) {
  return { classification, reason, ...(resetAt && { resetAt: resetAt.toISOString() }) };
}

function exhausted(
  profile: string,
  id: string,
  file: string,
  supported: string[],
  attempts: ProfileAttempt[],
  failures: (Exclusion & { harness: string })[],
): ProfileError | ProfileExhaustedError {
  const summary = attempts.map((a) => `${a.harness}/${a.model}: ${a.reason}`).join("; ");
  const limited = failures.filter((failure) => isLimit(failure.classification));
  const last = limited.at(-1);
  if (!last) {
    const error = new HarnessError(
      "model_unavailable",
      `No available model for profile ${profile} (${summary}). Install a missing CLI or use a supported harness (${supported.join(", ")}) in ${file}.`,
      { harness: id },
    );
    return Object.assign(error, { attempts });
  }
  const resets = limited.flatMap((failure) => (failure.resetAt ? [failure.resetAt.getTime()] : []));
  return new ProfileExhaustedError(
    profile,
    last.classification,
    `Every model of profile ${profile} is exhausted or unavailable (${summary})`,
    attempts,
    { harness: id, ...(resets.length && { resetAt: new Date(Math.min(...resets)) }) },
  );
}
