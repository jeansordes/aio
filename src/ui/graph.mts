// The graph as terminal lines (spec 06.08.01): one line per step, loop or condition, nested by depth.
import { formatDuration, oneLine, table } from "./format.mts";
import type { WorkflowGraph } from "../graph/model.mts";
import { overlayRun, type NodeState, type RunGraph, type RunNode } from "../graph/overlay.mts";

export const SYMBOLS: Record<NodeState, string> = {
  pending: "·",
  running: "▶",
  waiting: "⏸",
  completed: "✓",
  failed: "✗",
  cancelled: "⊘",
  skipped: "-",
};

export type GraphLine = { cells: string[]; state?: NodeState };

/** A then/else pair shows the arm that has steps as "if" or "unless". */
function conditionLabel(node: Extract<RunNode, { kind: "branch" }>): { title: string; arms: typeof node.arms } {
  const arms = node.arms.filter((arm) => arm.nodes.length);
  const plain = node.arms.every((arm) => arm.label === "then" || arm.label === "else");
  if (plain && arms.length === 1) return { title: `${arms[0]!.label === "then" ? "if" : "unless"} ${node.label}`, arms };
  return { title: plain ? `if ${node.label}` : node.label, arms };
}

function lines(nodes: RunNode[], depth: number, run: boolean, now: number): GraphLine[] {
  const indent = "│ ".repeat(depth);
  const out: GraphLine[] = [];
  for (const node of nodes) {
    if (node.kind === "step") {
      const mark = run ? `${SYMBOLS[node.state]} ` : "";
      const kind = node.detail ? `${node.helper} ${node.detail}` : node.helper;
      // The symbol says completed or pending; the words are for the rest.
      const word = node.state === "completed" || node.state === "pending" ? [] : [node.state];
      const state = !run ? "" : [...word, ...(node.runs > 1 ? [`×${node.runs}`] : []), ...(node.attempts > 1 ? [`${node.attempts} attempts`] : [])].join(" ");
      const time = run && node.startedAt ? formatDuration(node.startedAt, node.endedAt, now) : "";
      out.push({ cells: [`${indent}${mark}${node.id}`, kind, state, time, node.outcome ? oneLine(node.outcome, 80) : ""], state: node.state });
    } else if (node.kind === "loop") {
      const count = run && node.iterations ? `×${node.iterations}` : "";
      out.push({ cells: [`${indent}↻ ${node.label}`, node.parallel ? "parallel" : "", count, "", ""], state: run ? node.state : undefined });
      out.push(...lines(node.body, depth + 1, run, now));
    } else {
      const { title, arms } = conditionLabel(node);
      const single = arms.length === 1 && title !== node.label;
      const taken = run && arms.length === 1 ? (arms[0]!.taken ? "taken" : node.state === "skipped" ? "not taken" : "") : "";
      out.push({ cells: [`${indent}◇ ${title}`, "", taken, "", ""], state: run ? node.state : undefined });
      if (single) out.push(...lines(arms[0]!.nodes, depth + 1, run, now));
      else {
        for (const arm of arms) {
          out.push({ cells: [`${indent}├ ${arm.label}`, "", run && arm.taken ? "taken" : "", "", ""] });
          out.push(...lines(arm.nodes, depth + 1, run, now));
        }
      }
    }
  }
  return out;
}

/** Rows of the graph, aligned; `run` false shows the graph alone, without states. */
export function graphRows(graph: RunGraph, { run = true, now = Date.now() }: { run?: boolean; now?: number } = {}): GraphLine[] {
  const rows = lines(graph.nodes, 0, run, now);
  if (graph.others.length) {
    rows.push({ cells: ["not in the graph:", "", "", "", ""] });
    for (const step of graph.others) {
      const state = step.status as NodeState;
      rows.push({
        cells: [`${SYMBOLS[state] ?? "▶"} ${oneLine(step.name ?? "(in progress)")}`, "", step.status, formatDuration(step.startedAt, step.endedAt, now), step.detail ? oneLine(step.detail, 80) : ""],
        state,
      });
    }
  }
  const aligned = table(rows.map((row) => row.cells));
  return rows.map((row, index) => ({ ...row, cells: [aligned[index]!] }));
}

export function graphLines(graph: RunGraph, options?: { run?: boolean; now?: number }): string[] {
  return graphRows(graph, options).map((row) => `  ${row.cells[0]}`);
}

export function warningLines(graph: Pick<RunGraph, "warnings" | "file">): string[] {
  return graph.warnings.map((w) => `  warning: ${graph.file}:${w.line}: ${w.message}`);
}

/**
 * At most `room` lines, keeping the active part in view: the first running or waiting line, else the
 * last line that ran.
 */
export function focusLines(rows: GraphLine[], room: number): string[] {
  const text = rows.map((row) => `  ${row.cells[0]}`);
  if (text.length <= room) return text;
  let focus = rows.findIndex((row) => row.state === "running" || row.state === "waiting");
  if (focus < 0) focus = rows.findLastIndex((row) => row.state && row.state !== "pending" && row.state !== "skipped");
  const keep = Math.max(1, room - 2);
  const start = Math.min(Math.max(0, focus - Math.floor(keep / 2)), text.length - keep);
  const end = start + keep;
  return [
    ...(start > 0 ? [`  … ${start} line(s) above`] : []),
    ...text.slice(start, end),
    ...(end < text.length ? [`  … ${text.length - end} line(s) below`] : []),
  ];
}

/** The graph of a workflow before any run, without states. */
export const staticGraphLines = (graph: WorkflowGraph): string[] => graphLines(overlayRun(graph, undefined), { run: false });
