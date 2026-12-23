// A run laid over its workflow graph (spec 06.08.01): each step of the run goes to the node that
// created it; arms and nodes that did not run are told apart from those still to come.
import { isEnded, type RunView, type StepView } from "../core/engine.mts";
import { stepNodes, type BranchNode, type GraphNode, type GraphWarning, type LoopNode, type StepNode, type WorkflowGraph } from "./model.mts";

export type NodeState = "pending" | "running" | "waiting" | "completed" | "failed" | "cancelled" | "skipped";

export type RunStepNode = StepNode & {
  state: NodeState;
  /** Steps of the run created by this node: one per loop iteration. */
  runs: number;
  /** Most attempts of one of these steps. */
  attempts: number;
  startedAt?: string;
  endedAt?: string;
  /** Decision, answer or error of the latest step, in a few words. */
  outcome?: string;
};
export type RunBranchNode = Omit<BranchNode, "arms"> & { state: NodeState; arms: { label: string; taken: boolean; nodes: RunNode[] }[] };
export type RunLoopNode = Omit<LoopNode, "body"> & { state: NodeState; iterations: number; body: RunNode[] };
export type RunNode = RunStepNode | RunBranchNode | RunLoopNode;

export type RunGraph = {
  workflow: string;
  file: string;
  line: number;
  warnings: GraphWarning[];
  nodes: RunNode[];
  /** Steps of the run that no node matches, such as those of a changed workflow file. */
  others: StepView[];
};

const ORDER: NodeState[] = ["running", "waiting", "failed", "cancelled", "completed", "pending", "skipped"];
const worst = (states: NodeState[]): NodeState => ORDER.find((state) => states.includes(state)) ?? "pending";

function stateOf(status: string): NodeState {
  if (status === "completed" || status === "failed" || status === "cancelled" || status === "running" || status === "waiting") return status;
  if (status === "skipped") return "skipped";
  return "running";
}

/** `classify-*` matches `classify-3`; a step's own sub-steps (`id:until`, `id:wait-1`) count as the step. */
function matcher(id: string): RegExp | undefined {
  if (id === "?") return undefined;
  const pattern = id.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".+?");
  return new RegExp(`^(${pattern})(?::.*)?$`);
}

/** Literal characters first: `report-final` wins over `report-*`. */
const specificity = (node: StepNode) => (node.id.includes("*") ? 0 : 1000) + node.id.replace(/\*/g, "").length;

/**
 * Lays `view` over `graph`. `active` names the step known to be executing (from the agent logs), for the
 * engine reports an executing step without its name until it ends.
 */
export function overlayRun(graph: WorkflowGraph, view: RunView | undefined, active?: string): RunGraph {
  const nodes = stepNodes(graph.nodes);
  const ranked = [...nodes].sort((a, b) => specificity(b) - specificity(a)).map((node) => ({ node, regex: matcher(node.id) }));
  const matched = new Map<StepNode, { step: StepView; base: string }[]>();
  const others: StepView[] = [];
  for (const step of view?.steps ?? []) {
    const name = step.name ?? (step.status === "running" ? active : undefined);
    const hit = name === undefined ? undefined : ranked.map(({ node, regex }) => ({ node, match: regex?.exec(name) })).find(({ match }) => match);
    if (!hit) {
      others.push(step);
      continue;
    }
    const list = matched.get(hit.node) ?? [];
    list.push({ step, base: hit.match![1]! });
    matched.set(hit.node, list);
  }
  const ended = view ? isEnded(view.run.status) : false;

  const annotate = (node: GraphNode, skipped: boolean): RunNode => {
    if (node.kind === "step") {
      const list = matched.get(node) ?? [];
      if (!list.length) return { ...node, state: ended || skipped ? "skipped" : "pending", runs: 0, attempts: 0 };
      const steps = list.map((entry) => entry.step);
      const starts = steps.map((s) => s.startedAt).filter((t): t is string => !!t).sort();
      const ends = steps.map((s) => s.endedAt).filter((t): t is string => !!t).sort();
      const state = worst(steps.map((s) => stateOf(s.status)));
      const outcome = steps.findLast((s) => s.detail)?.detail;
      return {
        ...node,
        state,
        runs: new Set(list.map((entry) => entry.base)).size,
        attempts: Math.max(...steps.map((s) => s.attempts)),
        ...(starts[0] && { startedAt: starts[0] }),
        ...(state !== "running" && state !== "waiting" && ends.length && { endedAt: ends.at(-1) }),
        ...(outcome && { outcome }),
      };
    }
    if (node.kind === "loop") {
      const body = node.body.map((child) => annotate(child, skipped));
      const steps = stepNodes(body as GraphNode[]) as RunStepNode[];
      return { ...node, body, state: worst(body.map((child) => child.state)), iterations: Math.max(0, ...steps.map((s) => s.runs)) };
    }
    // Arms run once any of their steps did; when one did, the others did not.
    const ran = node.arms.map((arm) => stepNodes(arm.nodes).some((step) => matched.has(step)));
    const anyRan = ran.some(Boolean);
    const arms = node.arms.map((arm, index) => ({
      label: arm.label,
      taken: ran[index]!,
      nodes: arm.nodes.map((child) => annotate(child, skipped || (anyRan && !ran[index]))),
    }));
    const states = arms.flatMap((arm) => arm.nodes.map((child) => child.state));
    return { ...node, arms, state: anyRan ? worst(states.filter((s) => s !== "skipped")) : ended || skipped ? "skipped" : "pending" };
  };

  return { workflow: graph.workflow, file: graph.file, line: graph.line, warnings: graph.warnings, nodes: graph.nodes.map((node) => annotate(node, false)), others };
}
