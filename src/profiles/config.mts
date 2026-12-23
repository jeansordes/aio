// The v2 model-profiles.yaml (lib/model-profiles.js): same file, same format, same strictness.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { configDir } from "../paths.mts";

export type ProfileEntry = { harness: string; model: string };

/** Profile name to entries, highest priority first. */
export type Profiles = Record<string, ProfileEntry[]>;

/** An entry aio v3 cannot run, for the CLI to print. The file is shared with v2, so it is not an error. */
export type ProfileWarning = { profile: string; entry: number; harness: string; model: string; message: string };

export type LoadedProfiles = { file: string; profiles: Profiles; warnings: ProfileWarning[] };

export const BUILTIN_HARNESS_IDS: readonly string[] = ["claude", "codex"];

export class ProfileConfigError extends Error {
  readonly file: string | undefined;

  constructor(message: string, file?: string, options?: ErrorOptions) {
    super(file === undefined ? message : `${file}: ${message}`, options);
    this.name = "ProfileConfigError";
    this.file = file;
  }
}

export const profilesFile = (env: NodeJS.ProcessEnv = process.env): string => join(configDir(env), "model-profiles.yaml");

const RESERVED = ["__proto__", "constructor", "prototype"];
const validName = (name: string) => /^[a-zA-Z0-9_-]{1,64}$/.test(name) && !RESERVED.includes(name);
const nonempty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

export const unsupportedHarness = (harness: string) => `harness ${harness} is not supported by aio v3`;

/**
 * Checks the structure of the whole document (`{ profiles: ... }`) and returns its profiles.
 * Harness ids are not checked: v2 also has cursor and custom harnesses.
 */
export function validateProfiles(data: unknown, file?: string): Profiles {
  const fail = (message: string): never => {
    throw new ProfileConfigError(message, file);
  };
  const mapping = (value: unknown, allowed: readonly string[] | undefined, label: string): Record<string, unknown> => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return fail(`${label} must be a mapping.`);
    const unknown = allowed && Object.keys(value).find((key) => !allowed.includes(key));
    if (unknown !== undefined) return fail(`Unknown ${label} field: ${unknown}`);
    return value as Record<string, unknown>;
  };

  const root = mapping(data, ["profiles"], "model profiles");
  const profiles: Profiles = {};
  for (const [name, entries] of Object.entries(mapping(root.profiles, undefined, "profiles"))) {
    if (!validName(name)) fail(`Invalid profile name: ${name} (use 1 to 64 letters, digits, "-" or "_").`);
    if (!Array.isArray(entries) || !entries.length) {
      fail(`Profile ${name} needs at least one model: add a "- harness: ... / model: ..." entry or remove it.`);
    }
    profiles[name] = (entries as unknown[]).map((value, index) => {
      const label = `model ${index + 1} in ${name}`;
      const { harness, model } = mapping(value, ["harness", "model"], label);
      if (!nonempty(harness) || !nonempty(model)) return fail(`Profile ${name} needs a harness and model for every entry (${label}).`);
      return { harness, model };
    });
  }
  return profiles;
}

/**
 * A missing file means no profiles, as in v2. `harnessIds` are the supported ones, for the warnings:
 * pass the registry's ids() when custom harnesses are registered.
 */
export function loadProfiles(options: { env?: NodeJS.ProcessEnv; harnessIds?: readonly string[] } = {}): LoadedProfiles {
  const file = profilesFile(options.env);
  let data: unknown;
  try {
    data = parse(readFileSync(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { file, profiles: {}, warnings: [] };
    throw new ProfileConfigError(`Cannot read model profiles: ${(error as Error).message}`, file, { cause: error });
  }
  const profiles = validateProfiles(data, file);
  const supported = options.harnessIds ?? BUILTIN_HARNESS_IDS;
  const warnings = Object.entries(profiles).flatMap(([profile, entries]) =>
    entries.flatMap(({ harness, model }, index) => supported.includes(harness) ? [] : [{
      profile, entry: index + 1, harness, model,
      message: `${file}: model ${index + 1} in ${profile} is skipped: ${unsupportedHarness(harness)}.`,
    }]));
  return { file, profiles, warnings };
}
