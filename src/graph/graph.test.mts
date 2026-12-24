import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { RunView } from "../core/engine.mts";
import { allowedHost } from "../web/server.mts";
import { extractGraphs } from "./extract.mts";
import { stepNodes, type GraphNode, type WorkflowGraph } from "./model.mts";
import { overlayRun, type RunNode } from "./overlay.mts";
import { readRunGraph, snapshotRunGraph, writeCurrentGraph } from "./store.mts";
import { focusLines, graphLines, graphRows } from "../ui/graph.mts";

const one = (source: string): WorkflowGraph => {
  const graphs = extractGraphs(source, "wf.ts");
  assert.equal(graphs.length, 1);
  return graphs[0]!;
};

/** Compact form: steps as "helper:id", loops as "loop[…]", branches as "if(label){then|else}". */
function shape(nodes: GraphNode[]): string {
  return nodes
    .map((node) =>
      node.kind === "step"
        ? `${node.helper}:${node.id}`
        : node.kind === "loop"
          ? `${node.parallel ? "parallel" : "loop"}[${shape(node.body)}]`
          : `if(${node.label}){${node.arms.map((arm) => shape(arm.nodes)).join("|")}}`,
    )
    .join(" ");
}

test("steps, loops and conditions are read from the source, types included", () => {
  const graph = one(`
    import type { WorkflowModule } from "@jeansordes/aio";
    type Item = { id: number };
    const wf: WorkflowModule = (aio) =>
      aio.workflow<{ dry?: boolean }>("demo", {}, async ({ input, script, agent: think, run }) => {
        const listed = await script("list", "ls", ["-1"]);
        const items: Item[] = await run("parse", () => JSON.parse(listed.stdout));
        for (const item of items) await think(\`review-\${item.id}\`, "low", "Review");
        if (!listed.ok) throw new Error("no list");
        if (input.dry) return { dry: true };
        await script("apply", "make", ["apply"]);
      });
    export default wf;
  `);
  assert.equal(graph.workflow, "demo");
  assert.equal(shape(graph.nodes), "script:list run:parse loop[agent:review-*] if(input.dry){|script:apply}");
  const review = stepNodes(graph.nodes).find((s) => s.id === "review-*")!;
  assert.equal(review.detail, "low");
  assert.equal(stepNodes(graph.nodes)[0]!.detail, "ls -1");
  assert.deepEqual(graph.warnings, []);
});

test("a context object, else-ifs, switches, ternaries and catch blocks", () => {
  const graph = one(`
    export default (aio) => aio.workflow("w", {}, async (ctx) => {
      const { ask } = ctx;
      try {
        if (ctx.input.a) await ctx.agent("a", undefined, "x");
        else if (ctx.input.b) await ctx.validate("b", { criteria: ["ok"], profile: "high" });
      } catch {
        await ask("why", { question: "Why?" });
      }
      switch (ctx.input.mode) {
        case "fast": await ctx.sleep("nap", "1m"); break;
        default: break;
      }
      ctx.input.c ? await ctx.approve("c", { message: "?" }) : null;
    });
  `);
  assert.equal(
    shape(graph.nodes),
    "if(ctx.input.a){agent:a|if(ctx.input.b){validate:b|}} if(on error){ask:why} if(switch (ctx.input.mode)){sleep:nap} if(ctx.input.c){approve:c|}",
  );
  const [a, b] = stepNodes(graph.nodes);
  assert.equal(a!.detail, "mid");
  assert.equal(b!.detail, "high");
});

test("functions of the file are inlined, with the step ID their caller gives", () => {
  const graph = one(`
    async function review(ctx, round) {
      return ctx.agent(\`review-\${round}\`, "low", "go");
    }
    export default (aio) => aio.workflow("w", {}, async (context) => {
      const ctx = context as any;
      const run = (id: string, action: () => unknown) => (ctx.run ? ctx.run(id, action) : ctx.step.run(id, action));
      await run("load", () => 1);
      await review(context, 1);
    });
  `);
  // Both arms of the compatibility switch run the same step: no branch.
  assert.equal(shape(graph.nodes), "run:load agent:review-*");
  assert.equal(stepNodes(graph.nodes)[0]!.line, 8, "the step is placed at the call of the wrapper");
});

test("Promise.all runs iterations together; aio 0.11 step.run is read too", () => {
  const graph = one(`
    export default (aio) => aio.workflow("w", {}, async ({ step, run }) => {
      await step.run("old", () => 1);
      await Promise.all([1, 2].map((n) => run(\`ship-\${n}\`, () => n)));
      await Promise.all([run("a", () => 1), run("b", () => 2)]);
    });
  `);
  assert.equal(shape(graph.nodes), "run:old parallel[run:ship-*] parallel[run:a run:b]");
});

test("what the graph cannot show becomes a warning", () => {
  const graph = one(`
    import { helper } from "./helper.ts";
    export default (aio) => aio.workflow("w", {}, async (ctx) => {
      const id = String(Math.random());
      await ctx.run(id, () => 1);
      await ctx.run(\`\${id}\`, () => 1);
      await helper(ctx);
    });
  `);
  assert.equal(shape(graph.nodes), "run:? run:?");
  assert.deepEqual(
    graph.warnings.map((w) => w.line),
    [5, 6, 7],
  );
  assert.match(graph.warnings[2]!.message, /helper\(\) receives the workflow context/);
});

test("every shipped example has a complete graph", () => {
  const directory = new URL("../../examples/v3/", import.meta.url);
  for (const name of readdirSync(directory).filter((n) => n.endsWith(".ts"))) {
    const graphs = extractGraphs(readFileSync(new URL(name, directory), "utf8"), name);
    assert.ok(graphs.length, `${name}: no workflow`);
    for (const graph of graphs) {
      assert.ok(stepNodes(graph.nodes).length, `${name}: no step`);
      assert.deepEqual(graph.warnings, [], `${name}: ${JSON.stringify(graph.warnings)}`);
    }
  }
});

const GRAPH = one(`
  export default (aio) => aio.workflow("w", {}, async ({ input, script, approve, run }) => {
    await script("fetch", "true");
    for (let i = 0; i < 3; i++) await script(\`work-\${i}\`, "true");
    if (input.review) await approve("review", { message: "ok?" });
    else await run("auto", () => 1);
    await run("finish", () => 1);
  });
`);

const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();
const view = (status: RunView["run"]["status"], steps: RunView["steps"]): RunView => ({
  run: { id: "r1", workflow: "p/w", status, startedAt: at(0) },
  steps,
  pending: [],
});
const done = (name: string, from = 0, to = 1) => ({ name, status: "completed", startedAt: at(from), endedAt: at(to), attempts: 1 });
const find = (nodes: RunNode[], id: string): RunNode | undefined => {
  for (const node of nodes) {
    if (node.kind === "step" && node.id === id) return node;
    const inner = node.kind === "loop" ? node.body : node.kind === "branch" ? node.arms.flatMap((a) => a.nodes) : [];
    const found = find(inner, id);
    if (found) return found;
  }
  return undefined;
};

test("a run is laid over its graph: iterations, taken arms, steps outside the graph", () => {
  const steps = [done("fetch"), done("work-0"), done("work-1"), { ...done("work-2"), attempts: 2 }, done("auto"), { name: "auto:extra", status: "completed", attempts: 1 }, done("stray")];
  const graph = overlayRun(GRAPH, view("running", steps));
  const loop = graph.nodes[1]!;
  assert.equal(loop.kind === "loop" && loop.iterations, 3);
  const work = find(graph.nodes, "work-*")!;
  assert.equal(work.kind === "step" && work.runs, 3);
  assert.equal(work.kind === "step" && work.attempts, 2);
  const branch = graph.nodes[2]!;
  assert.ok(branch.kind === "branch");
  assert.deepEqual(branch.arms.map((a) => a.taken), [false, true]);
  assert.equal(find(graph.nodes, "review")!.state, "skipped", "the arm not taken is skipped");
  assert.equal(find(graph.nodes, "finish")!.state, "pending", "still to come while the run goes on");
  assert.deepEqual(graph.others.map((s) => s.name), ["stray"]);
  assert.equal(overlayRun(GRAPH, view("completed", steps)).nodes.at(-1)!.state, "skipped", "never ran once the run ended");
});

test("an executing step without a name is placed with the active agent log", () => {
  const graph = overlayRun(GRAPH, view("running", [done("fetch"), { name: undefined, status: "running", startedAt: at(1), attempts: 1 } as never]), "work-0");
  assert.equal(find(graph.nodes, "work-*")!.state, "running");
  assert.deepEqual(graph.others, []);
});

test("terminal lines: the graph alone, then with a run", () => {
  assert.deepEqual(graphLines(overlayRun(GRAPH, undefined), { run: false }).map((l) => l.trimEnd()), [
    "  fetch              script true",
    "  ↻ for i < 3",
    "  │ work-*           script true",
    "  ◇ if input.review",
    "  ├ then",
    "  │ review           approve",
    "  ├ else",
    "  │ auto             run",
    "  finish             run",
  ]);
  const lines = graphLines(overlayRun(GRAPH, view("failed", [done("fetch"), { ...done("work-0"), status: "failed", detail: "boom" }])), { now: Date.parse(at(9)) });
  assert.match(lines[0]!, /✓ fetch\s+script true\s+1s/);
  assert.match(lines[2]!, /│ ✗ work-\*\s+script true\s+failed\s+1s\s+boom/);
  assert.match(lines.at(-1)!, /- finish\s+run\s+skipped/);
});

test("a long graph keeps the running line in view", () => {
  const rows = graphRows(overlayRun(GRAPH, view("running", [done("fetch"), { name: "work-0", status: "running", startedAt: at(1), attempts: 1 }])));
  const shown = focusLines(rows, 5);
  assert.ok(shown.length <= 5);
  assert.ok(shown.some((line) => line.includes("▶ work-*")));
  assert.match(shown.at(-1)!, /line\(s\) below/);
});

test("a run keeps the graph it started with", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "aio-graph-"));
  try {
    writeCurrentGraph(dataDir, "p", GRAPH);
    snapshotRunGraph(dataDir, "p", "w", "r1");
    writeCurrentGraph(dataDir, "p", { ...GRAPH, nodes: [] });
    snapshotRunGraph(dataDir, "p", "w", "r1");
    assert.equal(readRunGraph(dataDir, { id: "r1", workflow: "p/w" })!.nodes.length, GRAPH.nodes.length);
    assert.equal(readRunGraph(dataDir, { id: "r2", workflow: "p/w" })!.nodes.length, 0, "without a copy: the current graph");
    snapshotRunGraph(dataDir, "p", "missing", "r3");
    assert.equal(readRunGraph(dataDir, { id: "r3", workflow: "p/missing" }), undefined);
    mkdirSync(join(dataDir, "runs", "r4"), { recursive: true });
    writeFileSync(join(dataDir, "runs", "r4", "graph.json"), "not json");
    assert.equal(readRunGraph(dataDir, { id: "r4", workflow: "p/w" })!.nodes.length, 0);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("the web view answers its own names only", () => {
  assert.ok(allowedHost("127.0.0.1:8290"));
  assert.ok(allowedHost("[::1]:8290"));
  assert.ok(allowedHost("100.101.102.103:8290"));
  assert.ok(allowedHost("localhost:8290"));
  assert.ok(allowedHost("box.tail1234.ts.net"));
  assert.ok(allowedHost("aio.example.org", { AIO_WEB_HOSTS: "aio.example.org" }));
  assert.ok(!allowedHost("evil.example.com:8290"));
  assert.ok(!allowedHost(undefined));
});
