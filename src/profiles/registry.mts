// Harness ids used by profiles, with their factories and an "is the CLI installed?" check.
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { createClaudeHarness, type ClaudeHarnessOptions } from "../harness/claude.mts";
import { createCodexHarness, type CodexHarnessOptions } from "../harness/codex.mts";
import type { Harness } from "../harness/contract.mts";

export type HarnessProvider = {
  create(): Harness;
  /** False skips the entry, as v2 did for a missing executable. */
  available(cwd: string): boolean;
};

export type HarnessRegistry = {
  /** Adds or replaces a harness. */
  register(id: string, provider: HarnessProvider): void;
  get(id: string): HarnessProvider | undefined;
  ids(): string[];
};

/** A command with a path separator is a file (relative to cwd); otherwise it is looked up on PATH. */
export function isExecutable(command: string, env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): boolean {
  if (!command) return false;
  const directories = /[/\\]/.test(command) ? [""] : (env.PATH ?? "").split(delimiter).filter(Boolean);
  return directories.some((directory) => {
    try {
      const path = resolve(cwd, directory, command);
      accessSync(path, constants.X_OK);
      return statSync(path).isFile();
    } catch {
      return false;
    }
  });
}

// The two lookups below mirror the harnesses' own (claude.mts, codex.mts).
function claudeProvider(options: ClaudeHarnessOptions): HarnessProvider {
  const name = process.platform === "win32" ? "claude.exe" : "claude";
  return {
    create: () => createClaudeHarness(options),
    available: (cwd) => isExecutable(options.executable ?? name, options.env ?? process.env, cwd),
  };
}

function codexProvider(options: CodexHarnessOptions): HarnessProvider {
  return {
    create: () => createCodexHarness(options),
    available(cwd) {
      const env = options.env ?? process.env;
      const local = join(homedir(), ".local", "bin", "codex");
      const bin = options.codexPath ?? env.AIO_CODEX_BIN ?? (existsSync(local) ? local : "codex");
      return isExecutable(bin, env, cwd);
    },
  };
}

/** Registry with "claude" and "codex"; custom harnesses are added with register(). */
export function createHarnessRegistry(
  options: { claude?: ClaudeHarnessOptions; codex?: CodexHarnessOptions } = {},
): HarnessRegistry {
  const providers = new Map<string, HarnessProvider>([
    ["claude", claudeProvider(options.claude ?? {})],
    ["codex", codexProvider(options.codex ?? {})],
  ]);
  return {
    register: (id, provider) => void providers.set(id, provider),
    get: (id) => providers.get(id),
    ids: () => [...providers.keys()],
  };
}
