// What `agent` needs across steps: the model profiles of the worker, the harnesses of a project and
// one profile harness per run, so an exhausted harness stays excluded for the rest of the run.
import { createClaudeHarness, type ClaudeHarnessOptions } from "../harness/claude.mts";
import { createCodexHarness, type CodexHarnessOptions } from "../harness/codex.mts";
import type { Harness, RunOptions } from "../harness/contract.mts";
import { loadProfiles, type LoadedProfiles } from "../profiles/config.mts";
import { createProfileHarness, type ProfileAttempt, type ProfileHarness, type ProfileResult } from "../profiles/harness.mts";
import { createHarnessRegistry } from "../profiles/registry.mts";

export const DEFAULT_ACTION_PROFILE = "mid";
export const DEFAULT_VALIDATOR_PROFILE = "low";
/** Waits for a quota reset in one `agent` call, unless `maxWaits` says otherwise. */
export const DEFAULT_MAX_WAITS = 3;
/** Runs whose profile harnesses are kept; the least recently used one is dropped. */
const CACHED_RUNS = 500;

/** Loaded on first use and then kept for the life of the worker. A file that fails is read again. */
export type ProfileSource = (harnessIds: readonly string[]) => LoadedProfiles;

export function createProfileSource(env: NodeJS.ProcessEnv = process.env, warn = console.warn): ProfileSource {
  let loaded: LoadedProfiles | undefined;
  return (harnessIds) => {
    if (!loaded) {
      loaded = loadProfiles({ env, harnessIds });
      for (const warning of loaded.warnings) warn(`[worker] ${warning.message}`);
    }
    return loaded;
  };
}

/** Environment of agents and scripts: without the engine address and keys of the worker. */
export function childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith("INNGEST_")));
}

export function createAgents({ env, profiles }: { env: NodeJS.ProcessEnv; profiles: ProfileSource }) {
  const clean = childEnv(env);
  const registry = createHarnessRegistry({ claude: { env: clean }, codex: { env: clean } });
  const runs = new Map<string, Map<string, ProfileHarness>>();

  return {
    claude: (options: ClaudeHarnessOptions = {}) => createClaudeHarness({ env: clean, ...options }),
    codex: (options: CodexHarnessOptions = {}) => createCodexHarness({ env: clean, ...options }),
    register(id: string, harness: Harness): void {
      registry.register(id, { create: () => harness, available: () => true });
    },
    profileHarness(runId: string, profile: string): ProfileHarness {
      const cached = runs.get(runId) ?? new Map<string, ProfileHarness>();
      // Re-inserted to stay the most recently used.
      runs.delete(runId);
      runs.set(runId, cached);
      if (runs.size > CACHED_RUNS) runs.delete(runs.keys().next().value!);
      let harness = cached.get(profile);
      if (!harness) {
        harness = createProfileHarness(profile, { profiles: profiles(registry.ids()), registry });
        cached.set(profile, harness);
      }
      return harness;
    },
  };
}

/** Writes the profile attempts (entries tried and why) into the event log of the step. */
export function recordAttempts(profile: ProfileHarness, seen: (attempts: ProfileAttempt[]) => void): Harness {
  return {
    id: profile.id,
    async run(options: RunOptions) {
      const note = (attempts: ProfileAttempt[] | undefined) => {
        if (!attempts) return;
        seen(attempts);
        options.onEvent?.({ type: "raw", source: "aio", data: { profileAttempts: attempts } });
      };
      let result: ProfileResult;
      try {
        result = (await profile.run(options)) as ProfileResult;
      } catch (error) {
        note((error as { attempts?: ProfileAttempt[] }).attempts);
        throw error;
      }
      note(result.attempts);
      return result;
    },
  };
}
