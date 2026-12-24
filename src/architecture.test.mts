// Spec 07.00.02: only the engine adapter may import the engine packages.
// Spec 08.00.00: the interfaces reach aio through the application core only.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SRC = fileURLToPath(new URL(".", import.meta.url));
const ENGINE_IMPORT = /\bfrom\s+["'](inngest|inngest-cli)(\/[^"']*)?["']|import\(\s*["']inngest/;

function files(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? files(path) : /\.mts$/.test(entry.name) ? [path] : [];
  });
}

test("the engine packages are imported by the Inngest adapter only", () => {
  const offending = files(SRC)
    .map((path) => relative(SRC, path))
    .filter((path) => !path.startsWith(join("adapters", "inngest")))
    .filter((path) => ENGINE_IMPORT.test(readFileSync(join(SRC, path), "utf8")));
  assert.deepEqual(offending, []);
});

test("the core does not depend on adapters", () => {
  const offending = files(join(SRC, "core"))
    .filter((path) => /from\s+["'][./]*\/adapters\//.test(readFileSync(path, "utf8")))
    .map((path) => relative(SRC, path));
  assert.deepEqual(offending, []);
});

const imports = (path: string): string[] =>
  [...readFileSync(path, "utf8").matchAll(/^(?:import|export)\s[^;]*?from\s+["'](\.[^"']+)["']/gm)].map((m) => m[1]!);

test("the interfaces depend on the application core, never on what implements it", () => {
  // The terminal UI, the web view and the MCP server see the core (app/), the engine's plain types and text helpers.
  const allowed = /^\.\.\/(app|ui)\/|^\.\.\/core\/engine\.mts$|^\.\//;
  const offending = ["tui", "web", "mcp"]
    .flatMap((dir) => {
      try {
        return files(join(SRC, dir));
      } catch {
        return [];
      }
    })
    .flatMap((path) => imports(path).filter((target) => !allowed.test(target)).map((target) => `${relative(SRC, path)} -> ${target}`));
  assert.deepEqual(offending, []);
});

test("the application core does not depend on adapters, daemon or interfaces", () => {
  const forbidden = /^\.\.\/(adapters|daemon|client|cli|tui|web|mcp|worker|projects)\//;
  const offending = files(join(SRC, "app")).flatMap((path) =>
    imports(path).filter((target) => forbidden.test(target)).map((target) => `${relative(SRC, path)} -> ${target}`),
  );
  assert.deepEqual(offending, []);
});
