// The shape of a workflow, read from its source without running it (spec 06.08.00).

/** Workflow context helpers that create a step; their first argument is the step ID. */
export const STEP_HELPERS = ["run", "sleep", "sleepUntil", "invoke", "agentStep", "agent", "validate", "script", "approve", "ask"] as const;
export type StepHelper = (typeof STEP_HELPERS)[number];

export type StepNode = {
  kind: "step";
  helper: StepHelper;
  /** Step ID; `*` stands for the parts computed at run time, `?` for an ID the source does not show. */
  id: string;
  /** Profile of an agent, command of a script, duration of a sleep. */
  detail?: string;
  line: number;
};

/** An if, a switch, a conditional expression or a catch: one arm runs, or none. */
export type BranchNode = {
  kind: "branch";
  /** Source of the condition, shortened. */
  label: string;
  line: number;
  arms: { label: string; nodes: GraphNode[] }[];
};

/** A loop or an iteration callback; `parallel` when its iterations run together (Promise.all). */
export type LoopNode = {
  kind: "loop";
  label: string;
  line: number;
  parallel?: boolean;
  body: GraphNode[];
};

export type GraphNode = StepNode | BranchNode | LoopNode;

/** What the graph may not show faithfully. */
export type GraphWarning = { line: number; message: string };

export type WorkflowGraph = {
  /** Workflow ID, as given to aio.workflow(). */
  workflow: string;
  file: string;
  line: number;
  nodes: GraphNode[];
  warnings: GraphWarning[];
};

/** Every step node, depth first, in source order. */
export function stepNodes(nodes: GraphNode[]): StepNode[] {
  return nodes.flatMap((node) =>
    node.kind === "step" ? [node] : node.kind === "loop" ? stepNodes(node.body) : node.arms.flatMap((arm) => stepNodes(arm.nodes)),
  );
}
