// Worker unique : charge les workflows .ts de plusieurs projets et se connecte au serveur (mode Connect).
import { connect } from "inngest/connect";
import { readdirSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { inngest, aioFor } from "./aio.ts";

const projectRoots = ["projects/alpha", "projects/beta"].map((p) => resolve(import.meta.dir, p));

const functions: any[] = [];
for (const root of projectRoots) {
  const project = root.split("/").pop()!;
  const dir = join(root, ".aio/workflows");
  if (!existsSync(dir)) continue;
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".ts"))) {
    const mod = await import(join(dir, file));
    const fn = mod.default(aioFor(project, root));
    functions.push(fn);
    console.log(`[worker] ${project}/${file} → ${fn.id()}`);
  }
}

const conn = await connect({ apps: [{ client: inngest, functions }], instanceId: "aio-spike-worker" });
console.log(`[worker] connecté, état : ${conn.state}`);
