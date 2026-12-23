// Project registry (spec 06.00.02). It lives in the data directory, not the config directory:
// aio writes it by itself and it describes this machine only.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { dataDir as defaultDataDir } from "../paths.mts";

export type Project = { name: string; root: string };

export const registryFile = (dataDir = defaultDataDir()) => join(dataDir, "projects.json");

const isDirectory = (path: string) => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

/** Nearest directory, from `cwd` upwards, that contains `.aio/`. */
export function findProjectRoot(cwd: string): string | undefined {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (isDirectory(join(dir, ".aio"))) return realpathSync(dir);
    if (dirname(dir) === dir) return undefined;
  }
}

export function listProjects(dataDir = defaultDataDir()): Project[] {
  let text: string;
  try {
    text = readFileSync(registryFile(dataDir), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  try {
    const { projects } = JSON.parse(text) as { projects: Project[] };
    return projects.filter((p) => typeof p?.name === "string" && typeof p.root === "string");
  } catch {
    throw new Error(`Invalid project list in ${registryFile(dataDir)}. Fix or delete the file.`);
  }
}

/** Serializes read-modify-write between concurrent aio commands. */
function locked<T>(dataDir: string, action: () => T): T {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const lock = `${registryFile(dataDir)}.lock`;
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      closeSync(openSync(lock, "wx"));
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // Left behind by a killed command.
      const age = Date.now() - (statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
      if (age > 10_000 || Date.now() > deadline) rmSync(lock, { force: true });
      else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  try {
    return action();
  } finally {
    rmSync(lock, { force: true });
  }
}

function save(dataDir: string, projects: Project[]): void {
  const temporary = `${registryFile(dataDir)}.${process.pid}`;
  writeFileSync(temporary, `${JSON.stringify({ projects }, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, registryFile(dataDir));
}

/** Names go into function IDs and event names, so only letters, digits, "-" and "_". */
export function projectName(root: string, taken: Iterable<string>): string {
  const base = basename(root).toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "project";
  const used = new Set(taken);
  let name = base;
  for (let n = 2; used.has(name); n++) name = `${base}-${n}`;
  return name;
}

export function registerProject(root: string, dataDir = defaultDataDir()): { project: Project; added: boolean } {
  const real = realpathSync(root);
  const known = listProjects(dataDir).find((p) => p.root === real);
  if (known) return { project: known, added: false };
  return locked(dataDir, () => {
    const projects = listProjects(dataDir);
    const existing = projects.find((p) => p.root === real);
    if (existing) return { project: existing, added: false };
    const project = { name: projectName(real, projects.map((p) => p.name)), root: real };
    save(dataDir, [...projects, project]);
    return { project, added: true };
  });
}

/** Registers the project containing `cwd`, if any. */
export function registerCwd(cwd: string, dataDir = defaultDataDir()): Project | undefined {
  const root = findProjectRoot(cwd);
  return root === undefined ? undefined : registerProject(root, dataDir).project;
}

/** Removes by name or by path; returns the removed project. */
export function removeProject(target: string, cwd: string, dataDir = defaultDataDir()): Project | undefined {
  return locked(dataDir, () => {
    const projects = listProjects(dataDir);
    const path = resolve(cwd, target);
    const real = existsSync(path) ? realpathSync(path) : path;
    const found = projects.find((p) => p.name === target) ?? projects.find((p) => p.root === real);
    if (found) save(dataDir, projects.filter((p) => p !== found));
    return found;
  });
}
