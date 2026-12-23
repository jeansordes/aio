// TypeScript version of examples/scripts.yaml: script steps only, routed by what a script prints.
// No agent and no model profile needed.
//
//   aio run scripts
import type { WorkflowModule } from "@jeansordes/aio";

const prepare = "require('node:fs').writeFileSync('.aio/script-demo.txt', 'koala')";
const inspect = `const ok = require('node:fs').readFileSync('.aio/script-demo.txt', 'utf8') === 'koala';
console.log(JSON.stringify({ to: ok ? 'complete' : 'prepare', summary: ok ? 'File contains koala.' : 'File needs correction.' }))`;

/** Fails the run for good: a plain error would be retried. */
const stop = (message: string) => Object.assign(new Error(message), { name: "NonRetriableError" });

const scripts: WorkflowModule = (aio) =>
  aio.workflow("scripts", { description: "Script action and routing demonstration" }, async ({ script }) => {
    for (let round = 1; round <= 3; round++) {
      const prepared = await script(`prepare-${round}`, "node", ["-e", prepare]);
      if (!prepared.ok) throw stop(`prepare failed: ${prepared.stderr}`);
      const inspected = await script(`inspect-${round}`, "node", ["-e", inspect]);
      if (!inspected.ok) throw stop(`inspect failed: ${inspected.stderr}`);
      const route = JSON.parse(inspected.stdout) as { to: "prepare" | "complete"; summary: string };
      if (route.to === "complete") return route;
    }
    throw stop("The file is still wrong after 3 rounds.");
  });

export default scripts;
