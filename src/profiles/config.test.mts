import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { loadProfiles, ProfileConfigError } from "./config.mts";

const root = mkdtempSync(join(tmpdir(), "aio-profiles-"));
after(() => rmSync(root, { recursive: true, force: true }));
const env = { XDG_CONFIG_HOME: root };
const file = join(root, "aio", "model-profiles.yaml");
mkdirSync(join(root, "aio"));
const load = (yaml: string, harnessIds?: string[]) => {
  writeFileSync(file, yaml);
  return loadProfiles({ env, ...(harnessIds && { harnessIds }) });
};

test("a missing file means no profiles", () => {
  assert.deepEqual(loadProfiles({ env: { XDG_CONFIG_HOME: join(root, "none") } }).profiles, {});
});

test("loads the v2 format and keeps the order", () => {
  const loaded = load(`
profiles:
  mid:
    - harness: codex
      model: primary
    - harness: claude
      model: fallback
`);
  assert.equal(loaded.file, file);
  assert.deepEqual(loaded.profiles, {
    mid: [{ harness: "codex", model: "primary" }, { harness: "claude", model: "fallback" }],
  });
});

test("unsupported harnesses are kept and reported as warnings", () => {
  const yaml = `
profiles:
  mid:
    - harness: cursor
      model: a
    - harness: codex
      model: b
  old:
    - harness: custom
      model: c
`;
  const loaded = load(yaml);
  assert.equal(loaded.profiles.mid!.length, 2);
  assert.deepEqual(loaded.warnings.map((w) => [w.profile, w.entry, w.harness, w.model]), [
    ["mid", 1, "cursor", "a"], ["old", 1, "custom", "c"],
  ]);
  assert.equal(loaded.warnings[0]!.message, `${file}: model 1 in mid is skipped: harness cursor is not supported by aio v3.`);
  assert.deepEqual(load(yaml, ["codex", "custom"]).warnings.map((w) => w.harness), ["cursor"]);
});

const invalid: [string, string, RegExp][] = [
  ["bad YAML", "profiles: [", /Cannot read model profiles/],
  ["empty file", "", /must be a mapping/],
  ["unknown top field", "profiles: {}\nother: 1", /Unknown model profiles field: other/],
  ["profiles list", "profiles: []", /profiles must be a mapping/],
  ["bad name", "profiles: { 'a b': [ { harness: codex, model: m } ] }", /Invalid profile name: a b/],
  ["empty list", "profiles: { low: [] }", /Profile low needs at least one model/],
  ["not a list", "profiles: { low: codex }", /Profile low needs at least one model/],
  ["entry field", "profiles: { low: [ { harness: codex, model: m, x: 1 } ] }", /Unknown model 1 in low field: x/],
  ["no model", "profiles: { low: [ { harness: codex } ] }", /needs a harness and model/],
];
for (const [name, yaml, message] of invalid) {
  test(`rejects ${name} with the file path`, () => {
    assert.throws(() => load(yaml), (error: unknown) => {
      assert.ok(error instanceof ProfileConfigError);
      assert.equal(error.file, file);
      assert.ok(error.message.startsWith(`${file}: `));
      assert.match(error.message, message);
      return true;
    });
  });
}
