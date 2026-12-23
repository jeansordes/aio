// aio init (spec 06.07.00): an example workflow in .aio/workflows and the types an editor needs.
//
// Workflow files only `import type` from "@jeansordes/aio". Editors resolve it through
// .aio/node_modules/@jeansordes/aio, a link to the installed aio: it works the same for a global
// install, npx and a source checkout, and the package's own dependencies resolve from its real path.
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { profilesFile } from "../profiles/config.mts";
import { registerProject } from "../projects/registry.mts";
import { parseArgs } from "./args.mts";
import type { CliContext } from "./main.mts";

const EXAMPLES: Record<string, { file: string; run: string }> = {
  goal: { file: "goal.ts", run: `aio run goal '{"objective":"...","criteria":["..."]}'` },
  implement: { file: "implement-and-validate.ts", run: `aio run implement-and-validate '{"testCommand":["npm","test"]}'` },
  scripts: { file: "scripts.ts", run: "aio run scripts" },
  approval: { file: "approval.ts", run: "aio run approval" },
};

export const INIT_USAGE = `Usage: aio init [--example goal|implement|scripts|approval] [--force]
Create .aio/workflows in the current directory with an example (default: goal) and editor
types, and register the project. Existing files are kept unless --force is given.`;

/** src/cli and dist/cli are both two levels below the package root. */
const packageRoot = fileURLToPath(new URL("../../", import.meta.url));

const TSCONFIG = `${JSON.stringify(
  {
    compilerOptions: {
      target: "es2023",
      module: "preserve",
      moduleResolution: "bundler",
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      allowImportingTsExtensions: true,
    },
    include: ["workflows/**/*.ts"],
  },
  null,
  2,
)}\n`;

const PROFILES_EXAMPLE = `profiles:
  low:
    - { harness: claude, model: haiku }
  mid:
    - { harness: claude, model: sonnet }
    - { harness: codex, model: <a model your codex CLI accepts> }
  high:
    - { harness: claude, model: opus }`;

/** True when node resolution from `directory` already finds the package, as with a local install. */
function installedAbove(directory: string): boolean {
  for (let dir = directory; ; dir = dirname(dir)) {
    if (existsSync(join(dir, "node_modules", "@jeansordes", "aio", "package.json"))) return true;
    if (dirname(dir) === dir) return false;
  }
}

/** The link is generated: a broken one is replaced, anything that is not a link is left alone. */
function linkTypes(root: string, force: boolean): string | undefined {
  const link = join(root, ".aio", "node_modules", "@jeansordes", "aio");
  const current = lstatSync(link, { throwIfNoEntry: false });
  if (!current && installedAbove(root)) return undefined;
  if (current) {
    if (!current.isSymbolicLink() || (existsSync(link) && !force)) return "kept";
    rmSync(link);
  }
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync(realpathSync(packageRoot), link, "junction");
  return "linked";
}

/** .aio/.gitignore only lists what init or an example creates: v3 keeps runtime data elsewhere. */
function ignore(root: string, entries: string[]): boolean {
  const file = join(root, ".aio", ".gitignore");
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const known = new Set(text.split("\n").map((line) => line.trim()));
  const missing = entries.filter((entry) => !known.has(entry));
  if (!missing.length) return false;
  writeFileSync(file, `${text}${text && !text.endsWith("\n") ? "\n" : ""}${missing.join("\n")}\n`);
  return true;
}

export function initCommand(args: string[], { cwd, env, dataDir, write }: CliContext): number {
  const { positionals, values, flags, help } = parseArgs(args, INIT_USAGE, { values: ["--example"], flags: ["--force"] });
  if (help) return write(INIT_USAGE), 0;
  const name = values.get("--example") ?? "goal";
  if (positionals.length || !Object.hasOwn(EXAMPLES, name)) throw new Error(INIT_USAGE);
  const example = EXAMPLES[name]!;
  const force = flags.has("--force");
  const root = realpathSync(cwd);
  mkdirSync(join(root, ".aio", "workflows"), { recursive: true });

  const create = (path: string, content: string) => {
    try {
      writeFileSync(join(root, path), content, { flag: force ? "w" : "wx" });
      write(`Wrote ${path}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      write(`Kept ${path} (already exists; --force overwrites it)`);
    }
  };
  create(`.aio/workflows/${example.file}`, readFileSync(join(packageRoot, "examples", "v3", example.file), "utf8"));
  create(".aio/tsconfig.json", TSCONFIG);

  const linked = linkTypes(root, force);
  if (linked === "linked") write(`Linked .aio/node_modules/@jeansordes/aio for editor types`);
  const entries = [...(linked ? ["node_modules"] : []), ...(name === "scripts" ? ["script-demo.txt"] : [])];
  if (entries.length && ignore(root, entries)) write("Updated .aio/.gitignore");

  const { project } = registerProject(root, dataDir);
  write(`Registered project "${project.name}" (${project.root})`);

  const profiles = profilesFile(env);
  const steps = [
    ...(name !== "scripts" && !existsSync(profiles) ? [`Create ${profiles}, for instance:\n\n${PROFILES_EXAMPLE}\n`] : []),
    "aio daemon start",
    example.run,
    "aio status",
    "aio watch",
  ];
  write(`\nNext steps:\n${steps.map((step) => `  ${step.replaceAll("\n", "\n  ")}`).join("\n")}`);
  return 0;
}
