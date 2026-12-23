// aio init and the shipped v3 examples (spec 06.07.00).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { listProjects } from "../projects/registry.mts";
import { runV3 } from "./main.mts";

const repository = fileURLToPath(new URL("../..", import.meta.url));
const temporary = realpathSync(mkdtempSync(join(tmpdir(), "aio-init-")));
const dataDir = join(temporary, "data");
after(() => rmSync(temporary, { recursive: true, force: true }));

const env = { XDG_CONFIG_HOME: join(temporary, "config") };
let output = "";
const init = async (cwd: string, ...args: string[]) => {
  output = "";
  mkdirSync(cwd, { recursive: true });
  return runV3(["init", ...args], { cwd, env, dataDir, write: (line) => (output += `${line}\n`) });
};
const read = (...parts: string[]) => readFileSync(join(...parts), "utf8");

test("creates the Goal workflow and editor types, registers the project and prints next steps", async () => {
  const root = join(temporary, "demo");
  assert.equal(await init(root), 0);
  assert.deepEqual(readdirSync(join(root, ".aio", "workflows")), ["goal.ts"]);
  assert.equal(read(root, ".aio", "workflows", "goal.ts"), read(repository, "examples", "v3", "goal.ts"));
  assert.ok(JSON.parse(read(root, ".aio", "tsconfig.json")).include);
  const link = join(root, ".aio", "node_modules", "@jeansordes", "aio");
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.equal(realpathSync(link), realpathSync(repository));
  assert.equal(read(root, ".aio", ".gitignore"), "node_modules\n");
  assert.deepEqual(listProjects(dataDir), [{ name: "demo", root }]);
  for (const text of ["aio daemon start", `aio run goal '{"objective"`, "aio status", "aio watch", "model-profiles.yaml"]) {
    assert.ok(output.includes(text), text);
  }
});

test("keeps existing files, unless --force is given", async () => {
  const root = join(temporary, "kept");
  await init(root);
  const workflow = join(root, ".aio", "workflows", "goal.ts");
  writeFileSync(workflow, "// mine\n");
  writeFileSync(join(root, ".aio", "tsconfig.json"), "{}");
  await init(root);
  assert.match(output, /Kept \.aio\/workflows\/goal\.ts/);
  assert.equal(read(workflow), "// mine\n");
  assert.equal(read(root, ".aio", "tsconfig.json"), "{}");
  assert.equal(read(root, ".aio", ".gitignore"), "node_modules\n");
  await init(root, "--force");
  assert.match(read(workflow), /aio\.workflow\(/);
  assert.notEqual(read(root, ".aio", "tsconfig.json"), "{}");
});

test("each example, a broken types link, a local install, help and bad arguments", async () => {
  const root = join(temporary, "examples");
  for (const example of ["goal", "implement", "scripts", "approval"]) assert.equal(await init(root, "--example", example), 0);
  assert.deepEqual(readdirSync(join(root, ".aio", "workflows")).sort(), ["approval.ts", "goal.ts", "implement-and-validate.ts", "scripts.ts"]);
  assert.equal(read(root, ".aio", ".gitignore"), "node_modules\nscript-demo.txt\n");

  const link = join(root, ".aio", "node_modules", "@jeansordes", "aio");
  rmSync(link);
  symlinkSync(join(temporary, "gone"), link);
  await init(root);
  assert.equal(realpathSync(link), realpathSync(repository));

  const local = join(temporary, "local");
  mkdirSync(join(local, "node_modules", "@jeansordes", "aio"), { recursive: true });
  writeFileSync(join(local, "node_modules", "@jeansordes", "aio", "package.json"), "{}");
  await init(local);
  assert.equal(existsSync(join(local, ".aio", "node_modules")), false);
  assert.equal(existsSync(join(local, ".aio", ".gitignore")), false);

  assert.equal(await init(root, "--help"), 0);
  assert.match(output, /Usage: aio init/);
  await assert.rejects(init(root, "--example", "nope"), /Usage: aio init/);
  await assert.rejects(init(root, "extra"), /Usage: aio init/);
});

test("the examples type-check against the public types", () => {
  const tsc = join(repository, "node_modules", "typescript", "bin", "tsc");
  try {
    execFileSync(process.execPath, [tsc, "-p", join(repository, "tsconfig.examples.json")], { encoding: "utf8", stdio: "pipe" });
  } catch (error) {
    assert.fail((error as { stdout: string }).stdout);
  }
});
