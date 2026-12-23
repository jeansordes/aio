import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { findProjectRoot, listProjects, registerCwd, removeProject } from "./registry.mts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "aio-registry-")));
after(() => rmSync(root, { recursive: true, force: true }));
const data = join(root, "data");

function project(path: string): string {
  mkdirSync(join(root, path, ".aio"), { recursive: true });
  return join(root, path);
}

test("registers the project above the current directory, once", () => {
  const app = project("a/My App");
  mkdirSync(join(app, "src", "deep"), { recursive: true });
  assert.equal(findProjectRoot(join(app, "src", "deep")), app);
  assert.equal(registerCwd(join(app, "src", "deep"), data)?.name, "my-app");
  registerCwd(app, data);
  assert.deepEqual(listProjects(data), [{ name: "my-app", root: app }]);
  assert.equal(registerCwd(root, data), undefined);
});

test("makes names unique and removes by name or path", () => {
  const second = project("b/My App");
  assert.equal(registerCwd(second, data)?.name, "my-app-2");
  assert.equal(removeProject("nothing", root, data), undefined);
  assert.equal(removeProject("./b/My App", root, data)?.name, "my-app-2");
  assert.equal(removeProject("my-app", root, data)?.name, "my-app");
  assert.deepEqual(listProjects(data), []);
});
