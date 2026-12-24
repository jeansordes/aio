// Frames of the terminal UI (spec 08.01.00): pure functions from what the core returns to lines.
import type { AgentTail, Overview, RunEntry, RunGraph, WorkflowEntry } from "../app/service.mts";
import { isEnded, type RunView } from "../core/engine.mts";
import { clean, formatDuration, formatTime, oneLine, recordLines, resultLines, statusOf } from "../ui/format.mts";
import { focusLines, graphRows } from "../ui/graph.mts";

export type Size = { columns: number; rows: number };

/** A line and how to show it; styles are applied after the text is cut to the width. */
export type Line = { text: string; style?: "title" | "dim" | "selected" | "alert" | "error" };

export type HomeRow = { kind: "run"; run: RunEntry } | { kind: "workflow"; workflow: WorkflowEntry };

const ICONS: Record<string, string> = {
  waiting: "⏸",
  running: "●",
  queued: "○",
  completed: "✓",
  failed: "✗",
  cancelled: "⊘",
  skipped: "–",
};

export const runState = (run: RunEntry): string => (!isEnded(run.status) && run.pending ? "waiting" : run.status);

/** What can be selected on the home screen, in display order: active runs, workflows, recent runs. */
export function homeRows(overview: Overview, recent = 10): { active: HomeRow[]; workflows: HomeRow[]; recent: HomeRow[] } {
  const running = overview.runs.filter((run) => !isEnded(run.status));
  // Runs waiting for an answer come first: they need the user.
  running.sort((a, b) => Number(b.pending > 0) - Number(a.pending > 0));
  return {
    active: running.map((run) => ({ kind: "run", run })),
    workflows: overview.projects.flatMap((p) => p.workflows.map((workflow) => ({ kind: "workflow" as const, workflow }))),
    recent: overview.runs.filter((run) => isEnded(run.status)).slice(0, recent).map((run) => ({ kind: "run", run })),
  };
}

export const selectableRows = (overview: Overview): HomeRow[] => {
  const { active, workflows, recent } = homeRows(overview);
  return [...active, ...workflows, ...recent];
};

function runLine(run: RunEntry, now: number): string {
  const state = runState(run);
  const label = state === "waiting" ? `waiting for you (${run.pending})` : state;
  const when = isEnded(run.status) ? formatTime(run.endedAt ?? run.startedAt ?? run.queuedAt).slice(5, 16) : "";
  return `${ICONS[state] ?? "?"} ${clean(run.workflow).padEnd(28)} ${label.padEnd(20)} ${formatDuration(run.startedAt ?? run.queuedAt, run.endedAt, now).padStart(7)}  ${when}`.trimEnd();
}

/** Keeps the selected line in view: returns the window of `body` that fits `room`. */
function scroll<T>(body: T[], selectedIndex: number, room: number): T[] {
  if (body.length <= room) return body;
  const start = Math.min(Math.max(0, selectedIndex - Math.floor(room / 2)), body.length - room);
  return body.slice(start, start + room);
}

export function renderHome(overview: Overview, selected: number, { columns, rows }: Size, { now = Date.now(), notice }: { now?: number; notice?: Line } = {}): Line[] {
  const { daemon, projects, error } = overview;
  const { active, workflows, recent } = homeRows(overview);
  const waiting = active.filter((row) => row.kind === "run" && row.run.pending).length;
  const daemonText = { running: "● daemon running", starting: "○ daemon starting", stopping: "○ daemon stopping", stopped: "○ daemon stopped" }[daemon.state];
  const counts = daemon.state === "running" ? `   ${active.length} active${waiting ? ` · ${waiting} waiting for you` : ""}` : "";
  const head: Line[] = [{ text: `aio   ${daemonText}${counts}`, style: "title" }];

  const body: Line[] = [];
  let index = 0;
  let selectedLine = 0;
  const section = (title: string, items: HomeRow[], empty: string, extra: Line[] = []) => {
    body.push({ text: "" }, { text: title, style: "dim" });
    if (!items.length && !extra.length) body.push({ text: `   ${empty}`, style: "dim" });
    for (const row of items) {
      const text = row.kind === "run" ? runLine(row.run, now) : `▷ ${clean(row.workflow.key)}`;
      const isSelected = index++ === selected;
      if (isSelected) selectedLine = body.length;
      const alert = row.kind === "run" && row.run.pending > 0;
      body.push({ text: `${isSelected ? "▸" : " "} ${text}`, ...(isSelected ? { style: "selected" as const } : alert ? { style: "alert" as const } : {}) });
    }
    body.push(...extra);
  };

  if (daemon.state !== "running") {
    body.push({ text: "" }, { text: "The daemon runs the workflows in the background. Press s to start it.", style: "alert" });
  } else if (error) body.push({ text: "" }, { text: `Runs unavailable: ${oneLine(error)}`, style: "error" });
  if (daemon.state === "running") section("In progress", active, "Nothing running.");
  const broken: Line[] = projects.flatMap((p) => [
    ...p.errors.map((e) => ({ text: `   ⚠ ${p.name}: ${oneLine(e.message, 200)} (${e.file.split("/").at(-1)})`, style: "error" as const })),
    ...p.files.map((file) => ({ text: `     ${p.name}/${file.split("/").at(-1)}`, style: "dim" as const })),
  ]);
  section(
    "Workflows",
    workflows,
    projects.length ? "No workflow loaded." : "No project yet: run aio init in a directory to create one.",
    broken,
  );
  if (daemon.state === "running") section("Recent", recent, "No run yet.");

  const keys = daemon.state === "running" ? "↑↓ move · ⏎ open · w web · q quit" : "s start the daemon · q quit";
  const foot: Line[] = [{ text: "" }, ...(notice ? [notice] : []), { text: keys, style: "dim" }];
  const room = Math.max(1, rows - head.length - foot.length);
  return fit([...head, ...scroll(body, selectedLine, room), ...foot], { columns, rows });
}

export type RunScreen = { view: RunView; graph?: RunGraph; agent?: AgentTail; logOffset: number };

export function renderRun({ view, graph, agent, logOffset }: RunScreen, { columns, rows }: Size, { now = Date.now(), notice }: { now?: number; notice?: Line } = {}): Line[] {
  const { run, steps, pending } = view;
  const status = statusOf(view);
  const head: Line[] = [
    { text: `${ICONS[status] ?? "?"} ${clean(run.workflow)}   ${status}   ${formatDuration(run.startedAt ?? run.queuedAt, run.endedAt, now)}`, style: "title" },
    { text: `run ${run.id}`, style: "dim" },
  ];

  const asks: Line[] = pending.flatMap((request) => [
    { text: "" },
    { text: `${request.kind === "approval" ? "Approval" : "Question"} ${clean(request.stepId)}: ${oneLine(request.message)}`, style: "alert" as const },
    { text: request.kind === "approval" ? "   a approve · r reject" : "   t answer", style: "alert" as const },
  ]);
  const ended = isEnded(run.status);
  const keys = [ended ? "" : pending.length ? "" : "c cancel", "PgUp/PgDn logs", "w web", "esc back", "q quit"].filter(Boolean).join(" · ");
  const foot: Line[] = [{ text: "" }, ...(notice ? [notice] : []), { text: keys, style: "dim" }];
  let room = Math.max(0, rows - head.length - asks.length - foot.length);

  // The latest steps, or the graph around the active step; two thirds of the room stays for the agent output.
  const rowsOfGraph = graph ? graphRows(graph, { now }) : undefined;
  const stepRoom = Math.max(2, Math.min((rowsOfGraph?.length ?? steps.length) + 1, Math.floor(room / 3)));
  let stepRows: Line[] = rowsOfGraph
    ? focusLines(rowsOfGraph, stepRoom - 1).map((text) => ({ text }))
    : steps.map((step) => ({
    text: `  ${(ICONS[step.status.toLowerCase()] ?? "·")} ${clean(step.name ?? "(step in progress)").padEnd(24)} ${formatDuration(step.startedAt, step.endedAt, now).padStart(7)}  ${[step.attempts > 1 ? `${step.attempts} attempts` : "", oneLine(step.detail ?? "", 120)].filter(Boolean).join(", ")}`.trimEnd(),
  }));
  if (!rowsOfGraph && stepRows.length > stepRoom - 1) {
    const kept = Math.max(0, stepRoom - 2);
    stepRows = [{ text: `  … ${stepRows.length - kept} earlier step(s)`, style: "dim" }, ...stepRows.slice(stepRows.length - kept)];
  }
  const body: Line[] = [{ text: "" }, { text: "Steps", style: "dim" }, ...(stepRows.length ? stepRows : [{ text: "  No step yet.", style: "dim" as const }])];
  room -= body.length;

  let tail: Line[] = [];
  const result = resultLines(view).map((text): Line => ({ text, ...(run.status === "failed" && { style: "error" as const }) }));
  if (room > 2) {
    const logs = agent ? agent.records.flatMap(recordLines) : [];
    const title: Line = agent ? { text: `Agent ${clean(agent.stepName)} (attempt ${agent.attempt})`, style: "dim" } : { text: "Agent", style: "dim" };
    const lines: Line[] = [...logs.map((text) => ({ text })), ...(result.length ? [{ text: "" }, ...result] : [])];
    const visible = room - 2;
    const end = Math.max(0, lines.length - Math.max(0, logOffset));
    const shown = lines.slice(Math.max(0, end - visible), end);
    tail = [{ text: "" }, title, ...(shown.length ? shown : [{ text: "  No agent output yet.", style: "dim" as const }])];
  }
  return fit([...head, ...body, ...tail, ...asks, ...foot], { columns, rows });
}

/** Cuts each line to the width and the frame to the height. */
function fit(lines: Line[], { columns, rows }: Size): Line[] {
  const width = Math.max(1, columns);
  return lines.slice(0, Math.max(1, rows)).map((line) => ({ ...line, text: [...line.text].length > width ? `${[...line.text].slice(0, width - 1).join("")}…` : line.text }));
}

const STYLES: Record<NonNullable<Line["style"]>, [string, string]> = {
  title: ["\x1b[1m", "\x1b[22m"],
  dim: ["\x1b[2m", "\x1b[22m"],
  selected: ["\x1b[7m", "\x1b[27m"],
  alert: ["\x1b[33m", "\x1b[39m"],
  error: ["\x1b[31m", "\x1b[39m"],
};

/** The frame as terminal output, drawn from the top left corner. */
export function paint(lines: Line[]): string {
  return `\x1b[H\x1b[2J${lines.map(({ text, style }) => (style ? `${STYLES[style][0]}${text}${STYLES[style][1]}` : text)).join("\r\n")}`;
}
