// aio as an MCP server (spec 08.04.00): an interface over the application core, for agents such
// as Claude Code, Codex or Claude Desktop. JSON-RPC 2.0, one message per line on stdio.
// Replies to approvals and questions stay with the human unless --allow-reply is given.
import { createInterface } from "node:readline";
import type { Aio, Overview, Reply, RunDetails } from "../app/service.mts";
import { isEnded } from "../core/engine.mts";
import { clean, formatDuration, oneLine, recordLines } from "../ui/format.mts";
import { staticGraphLines } from "../ui/graph.mts";
import { statusLines } from "../ui/status.mts";

export const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

export type McpOptions = {
  /** Directory a workflow named "<id>" alone is looked up from: where the client started aio mcp. */
  cwd: string;
  version: string;
  /** Exposes aio_reply: an agent may then approve, reject or answer in the user's name. */
  allowReply?: boolean;
  /** How often aio_wait looks at the run. */
  pollMs?: number;
  /** Longest aio_wait, in seconds. */
  maxWaitSeconds?: number;
};

type Json = Record<string, unknown>;
type Message = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Json };
type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };
type Tool = {
  name: string;
  description: string;
  inputSchema: Json;
  annotations: Json;
  call(args: Json, signal: AbortSignal): Promise<string>;
};

const INSTRUCTIONS = `aio runs durable agent workflows (TypeScript files in .aio/workflows/) in a background daemon.
Follow a run live by calling aio_wait repeatedly: it returns as soon as something changes (a step starts or ends, a request waits for the user, the run ends).
Approvals and questions are addressed to the user: tell them what is asked and how to reply (aio, aio web, or aio reply) unless aio_reply is available and they asked you to reply.`;

class ToolError extends Error {}

const text = (value: unknown, name: string): string => {
  if (typeof value !== "string" || !value.trim()) throw new ToolError(`${name} is required.`);
  return value;
};
const optionalText = (value: unknown, name: string): string | undefined => {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new ToolError(`${name} must be text.`);
  return value;
};
const integer = (value: unknown, name: string, min: number, max: number, fallback: number): number => {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) throw new ToolError(`${name} must be an integer from ${min} to ${max}.`);
  return value;
};

const runState = (run: { status: string; pending: number }) => (!isEnded(run.status as never) && run.pending ? `waiting for you (${run.pending})` : run.status);

export function overviewText({ daemon, projects, runs, error }: Overview, now = Date.now()): string {
  const lines = [`Daemon: ${daemon.state}`];
  const active = runs.filter((run) => !isEnded(run.status));
  const line = (run: (typeof runs)[number]) =>
    `  ${run.id}  ${clean(run.workflow)}  ${runState(run)}  ${formatDuration(run.startedAt ?? run.queuedAt, run.endedAt, now)}`;
  lines.push("", "In progress (waiting for the user first):");
  lines.push(...(active.length ? [...active.filter((r) => r.pending), ...active.filter((r) => !r.pending)].map(line) : ["  none"]));
  lines.push("", "Workflows (start with aio_start):");
  const workflows = projects.flatMap((project) => [
    ...project.workflows.map((w) => `  ${w.key}${w.warnings.length ? `  (${w.warnings.length} graph warning(s))` : ""}`),
    ...project.errors.map((e) => `  ${project.name}: failed to load ${e.file}: ${oneLine(e.message, 200)}`),
    ...project.files.map((file) => `  ${project.name}: ${file} (daemon stopped: not loaded)`),
  ]);
  lines.push(...(workflows.length ? workflows : ["  none (aio init creates one in a project)"]));
  const ended = runs.filter((run) => isEnded(run.status));
  lines.push("", "Recent:", ...(ended.length ? ended.map(line) : ["  none"]));
  if (daemon.state !== "running") lines.push("", "The daemon is not running: runs are unavailable. The user can start it with: aio daemon start");
  if (error) lines.push("", `Runs unavailable: ${error}`);
  return lines.join("\n");
}

/** What changed between two looks at a run, one line each. */
export function changes(before: RunDetails["view"], after: RunDetails["view"]): string[] {
  const out: string[] = [];
  if (before.run.status !== after.run.status) out.push(`run: ${before.run.status} → ${after.run.status}`);
  const key = (step: { name?: string }, index: number) => step.name ?? `#${index}`;
  const previous = new Map(before.steps.map((step, index) => [key(step, index), step]));
  after.steps.forEach((step, index) => {
    const old = previous.get(key(step, index));
    const name = step.name ?? "(step in progress)";
    if (!old) out.push(`step ${name}: ${step.status}${step.detail ? ` (${oneLine(step.detail, 200)})` : ""}`);
    else if (old.status !== step.status || old.attempts !== step.attempts) {
      out.push(`step ${name}: ${old.status} → ${step.status}${step.attempts > 1 ? `, attempt ${step.attempts}` : ""}${step.detail ? ` (${oneLine(step.detail, 200)})` : ""}`);
    }
  });
  const asked = new Set(before.pending.map((p) => p.stepId));
  for (const request of after.pending) {
    if (!asked.has(request.stepId)) out.push(`waiting for the user: ${request.kind} "${request.stepId}": ${oneLine(request.message, 300)}`);
  }
  const still = new Set(after.pending.map((p) => p.stepId));
  for (const request of before.pending) if (!still.has(request.stepId)) out.push(`answered: ${request.kind} "${request.stepId}"`);
  return out;
}

const signature = ({ run, steps, pending }: RunDetails["view"]) =>
  JSON.stringify([run.status, steps.map((s) => [s.name, s.status, s.attempts]), pending.map((p) => p.stepId)]);

function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => (signal.aborted ? resolve() : signal.addEventListener("abort", () => resolve(), { once: true })));
}

export function tools(aio: Aio, { cwd, allowReply = false, pollMs = 1000, maxWaitSeconds = 300 }: McpOptions): Tool[] {
  const runArg = { run: { type: "string", description: "Run ID (from aio_overview or aio_start)." } };
  const readOnly = { readOnlyHint: true, openWorldHint: false };

  async function agentTail(runId: string, lines: number): Promise<string[]> {
    const agent = await aio.activeAgent(runId).catch(() => undefined);
    if (!agent?.records.length) return [];
    return ["", `Agent ${clean(agent.stepName)} (attempt ${agent.attempt}), latest output:`, ...agent.records.flatMap(recordLines).slice(-lines)];
  }

  const list: Tool[] = [
    {
      name: "aio_overview",
      description: "Workflows that can be started, runs in progress (those waiting for the user first) and recent runs.",
      inputSchema: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 100, description: "Runs to list (default 20)." } } },
      annotations: { title: "aio overview", ...readOnly },
      call: async (args) => overviewText(await aio.overview({ limit: integer(args.limit, "limit", 1, 100, 20) })),
    },
    {
      name: "aio_run",
      description: "A run: status, steps over the workflow graph, pending approvals and questions, output or error, and the latest agent output.",
      inputSchema: { type: "object", properties: runArg, required: ["run"] },
      annotations: { title: "aio run", ...readOnly },
      call: async (args) => {
        const runId = text(args.run, "run");
        const { view, graph } = await aio.run(runId);
        return [...statusLines(view, Date.now(), graph), ...(isEnded(view.run.status) ? [] : await agentTail(runId, 20))].join("\n");
      },
    },
    {
      name: "aio_wait",
      description:
        "Waits until a run changes (a step starts or ends, a request waits for the user, the run ends) or the timeout passes, then says what changed. Call it again to keep following the run.",
      inputSchema: {
        type: "object",
        properties: { ...runArg, timeoutSeconds: { type: "integer", minimum: 1, maximum: maxWaitSeconds, description: `Longest wait (default 60, at most ${maxWaitSeconds}).` } },
        required: ["run"],
      },
      annotations: { title: "aio wait", ...readOnly },
      call: async (args, signal) => {
        const runId = text(args.run, "run");
        const seconds = integer(args.timeoutSeconds, "timeoutSeconds", 1, maxWaitSeconds, 60);
        const started = Date.now();
        const deadline = started + seconds * 1000;
        const first = await aio.run(runId);
        let current = first;
        if (!isEnded(first.view.run.status)) {
          while (Date.now() < deadline && !signal.aborted) {
            await Promise.race([new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, Math.max(0, deadline - Date.now())))), aborted(signal)]);
            if (signal.aborted) break;
            current = await aio.run(runId);
            if (signature(current.view) !== signature(first.view)) break;
          }
        }
        const { view, graph } = current;
        const changed = changes(first.view, view);
        const head = isEnded(first.view.run.status)
          ? [`The run had already ended (${view.run.status}).`]
          : changed.length
            ? ["Changes:", ...changed.map((line) => `  ${line}`)]
            : [`No change in ${Math.round((Date.now() - started) / 1000)}s; the run is ${view.pending.length ? "waiting for the user" : view.run.status}.`];
        return [...head, "", ...statusLines(view, Date.now(), graph), ...(isEnded(view.run.status) ? [] : await agentTail(runId, 10))].join("\n");
      },
    },
    {
      name: "aio_logs",
      description: "Agent output of a run (one step, or all), latest lines.",
      inputSchema: {
        type: "object",
        properties: { ...runArg, step: { type: "string", description: "Step ID." }, lines: { type: "integer", minimum: 1, maximum: 2000, description: "Latest lines (default 200)." } },
        required: ["run"],
      },
      annotations: { title: "aio logs", ...readOnly },
      call: async (args) => {
        const runId = text(args.run, "run");
        const step = optionalText(args.step, "step");
        const logs = await aio.logs(runId, step);
        if (!logs.length) return `No agent log for run ${runId}${step === undefined ? "" : `, step ${step}`}.`;
        const lines = logs.flatMap(({ stepName, attempt, records }) => [`== ${clean(stepName)} (attempt ${attempt})`, ...records.flatMap(recordLines)]);
        const keep = integer(args.lines, "lines", 1, 2000, 200);
        return [...(lines.length > keep ? [`… ${lines.length - keep} earlier line(s)`] : []), ...lines.slice(-keep)].join("\n");
      },
    },
    {
      name: "aio_graph",
      description: "Steps, conditions and loops of the workflows of a project, read from their source without running them.",
      inputSchema: { type: "object", properties: { workflow: { type: "string", description: "<project>/<id>, or <id> of the current project. Default: every workflow of the current project." } } },
      annotations: { title: "aio graph", ...readOnly },
      call: async (args) => {
        const { project, graphs, errors } = aio.projectGraphs(optionalText(args.workflow, "workflow"), cwd);
        const blocks = graphs.map((graph) => {
          const lines = graph.nodes.length ? staticGraphLines(graph) : ["  (no step found)"];
          return [`${project.name}/${graph.workflow}  (${graph.file}:${graph.line})`, ...lines, ...graph.warnings.map((w) => `  warning: line ${w.line}: ${w.message}`)].join("\n");
        });
        return [...blocks, ...errors.map((e) => `error: ${e}`)].join("\n\n") || `No workflow in project ${project.name}.`;
      },
    },
    {
      name: "aio_start",
      description: "Starts a workflow with a JSON object as input and returns the run ID. Follow it with aio_wait.",
      inputSchema: {
        type: "object",
        properties: {
          workflow: { type: "string", description: "<project>/<id>, or <id> of the project aio mcp was started in." },
          input: { type: "object", description: "Input of the workflow, checked against its schema.", additionalProperties: true },
        },
        required: ["workflow"],
      },
      annotations: { title: "aio start", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      call: async (args) => {
        const input = args.input ?? {};
        if (typeof input !== "object" || input === null || Array.isArray(input)) throw new ToolError("input must be a JSON object.");
        const runId = await aio.start(text(args.workflow, "workflow"), input, { cwd });
        return `Started run ${runId}. Follow it with aio_wait.`;
      },
    },
    {
      name: "aio_cancel",
      description: "Cancels a run: no further step starts. A step already executing is not interrupted.",
      inputSchema: { type: "object", properties: runArg, required: ["run"] },
      annotations: { title: "aio cancel", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      call: async (args) => {
        const runId = text(args.run, "run");
        return (await aio.cancel(runId)) === "cancelled" ? `Cancelled run ${runId}.` : `Cancellation of run ${runId} requested; it has not stopped yet.`;
      },
    },
  ];

  if (allowReply) {
    list.push({
      name: "aio_reply",
      description: "Replies in the user's name to a pending approval (approve or reject) or question (answer). Only when the user asked you to.",
      inputSchema: {
        type: "object",
        properties: {
          ...runArg,
          reply: { type: "string", enum: ["approve", "reject", "answer"] },
          text: { type: "string", description: "Comment of an approval, or the answer to a question." },
          step: { type: "string", description: "Step ID, when several requests wait." },
        },
        required: ["run", "reply"],
      },
      annotations: { title: "aio reply", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      call: async (args) => {
        const runId = text(args.run, "run");
        const comment = optionalText(args.text, "text");
        const step = optionalText(args.step, "step");
        let reply: Reply;
        if (args.reply === "answer") reply = { kind: "question", answer: text(args.text, "text") };
        else if (args.reply === "approve" || args.reply === "reject") reply = { kind: "approval", decision: args.reply, ...(comment !== undefined && { comment }) };
        else throw new ToolError('reply must be "approve", "reject" or "answer".');
        const sent = await aio.reply(runId, reply, step);
        return `Replied to "${sent.stepId}".${sent.received ? "" : " The run has not resumed yet."}`;
      },
    });
  }
  return list;
}

/** Answers JSON-RPC messages; `send` writes one message out. */
export function createMcpServer(aio: Aio, options: McpOptions, send: (message: Json) => void) {
  const toolList = tools(aio, options);
  const byName = new Map(toolList.map((tool) => [tool.name, tool]));
  const running = new Map<string | number, AbortController>();
  /** Requests the client cancelled: they get no answer (aborted requests otherwise answer with what they have). */
  const cancelled = new Set<string | number>();

  const reply = (id: Message["id"], result: Json) => send({ jsonrpc: "2.0", id, result });
  const fail = (id: Message["id"], code: number, message: string) => send({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

  async function callTool(id: string | number, params: Json): Promise<void> {
    const tool = byName.get(String(params.name));
    if (!tool) return fail(id, -32602, `Unknown tool: ${String(params.name)}`);
    const args = (params.arguments ?? {}) as Json;
    if (typeof args !== "object" || args === null || Array.isArray(args)) return fail(id, -32602, "arguments must be an object.");
    const controller = new AbortController();
    running.set(id, controller);
    let result: ToolResult;
    try {
      result = { content: [{ type: "text", text: await tool.call(args, controller.signal) }] };
    } catch (error) {
      // Errors of a tool go to the model, which can correct its call or tell the user.
      result = { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true };
    } finally {
      running.delete(id);
    }
    if (!cancelled.delete(id)) reply(id, result);
  }

  async function handle(message: Message): Promise<void> {
    const { id, method, params = {} } = message;
    if (typeof method !== "string") return id === undefined ? undefined : fail(id, -32600, "Invalid request.");
    // Notifications get no answer.
    if (id === undefined || id === null) {
      const controller = method === "notifications/cancelled" ? running.get(params.requestId as string | number) : undefined;
      if (controller) {
        cancelled.add(params.requestId as string | number);
        controller.abort();
      }
      return;
    }
    switch (method) {
      case "initialize": {
        const asked = String(params.protocolVersion ?? "");
        return reply(id, {
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "aio", version: options.version },
          instructions: INSTRUCTIONS,
        });
      }
      case "ping":
        return reply(id, {});
      case "tools/list":
        return reply(id, { tools: toolList.map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations })) });
      case "tools/call":
        return callTool(id, params);
      default:
        return fail(id, -32601, `Method not found: ${method}`);
    }
  }

  return {
    handle,
    /** One line of input: a message or a batch. */
    async receive(line: string): Promise<void> {
      if (!line.trim()) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return fail(null, -32700, "Parse error.");
      }
      const messages = Array.isArray(parsed) ? parsed : [parsed];
      await Promise.all(messages.map((m) => (typeof m === "object" && m !== null ? handle(m as Message) : fail(null, -32600, "Invalid request."))));
    },
    /** Ends the waits in progress: they answer with what they have. */
    close: () => running.forEach((controller) => controller.abort()),
  };
}

/** Serves on a pair of streams until the input ends. Nothing else may write to `output`. */
export async function serveMcp(aio: Aio, options: McpOptions, input: NodeJS.ReadableStream, output: NodeJS.WritableStream): Promise<void> {
  const server = createMcpServer(aio, options, (message) => void output.write(`${JSON.stringify(message)}\n`));
  const pending = new Set<Promise<void>>();
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    // Requests run side by side: a long aio_wait does not hold the others.
    const task = server.receive(line).finally(() => pending.delete(task));
    pending.add(task);
  }
  server.close();
  await Promise.allSettled(pending);
}
