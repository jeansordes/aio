// Mini-couche « aio » du spike : client Inngest + harnais (Claude Agent SDK, Codex SDK) + scripts.
import { Inngest } from "inngest";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { Codex } from "@openai/codex-sdk";
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { join } from "node:path";

export const inngest = new Inngest({ id: "aio-spike" });

export type AgentResult = { harness: string; text: string; events: Record<string, number>; tools: string[]; ms: number };

/** Session Claude Code via le Claude Agent SDK (authentification : abonnement de la CLI installée). */
export async function claude(prompt: string, opts: { cwd: string; model?: string; log?: string }): Promise<AgentResult> {
  const t0 = Date.now();
  const events: Record<string, number> = {};
  const tools: string[] = [];
  let text = "";
  for await (const msg of query({
    prompt,
    options: {
      cwd: opts.cwd,
      model: opts.model ?? "haiku",
      pathToClaudeCodeExecutable: process.env.CLAUDE_BIN ?? `${process.env.HOME}/.local/bin/claude`,
      permissionMode: "acceptEdits",
      allowedTools: ["Read", "Write", "Edit", "Glob", "Grep"],
      maxTurns: 15,
    },
  })) {
    const key = msg.type + ("subtype" in msg && msg.subtype ? `:${msg.subtype}` : "");
    events[key] = (events[key] ?? 0) + 1;
    if (msg.type === "assistant") {
      for (const c of msg.message.content as any[]) if (c.type === "tool_use") tools.push(`${c.name} ${JSON.stringify(c.input).slice(0, 120)}`);
    }
    if (opts.log) appendFileSync(opts.log, JSON.stringify(msg) + "\n");
    if (msg.type === "result") {
      if (msg.subtype !== "success") throw new Error(`Claude a échoué : ${msg.subtype}`);
      text = msg.result;
    }
  }
  return { harness: "claude", text, events, tools, ms: Date.now() - t0 };
}

/** Session Codex en lecture seule via le Codex SDK (authentification : « Sign in with ChatGPT »). */
export async function codex(prompt: string, opts: { cwd: string; outputSchema?: object; log?: string }): Promise<AgentResult & { output?: any }> {
  const t0 = Date.now();
  const thread = new Codex().startThread({ workingDirectory: opts.cwd, sandboxMode: "read-only", skipGitRepoCheck: true });
  const { events: stream } = await thread.runStreamed(prompt, opts.outputSchema ? { outputSchema: opts.outputSchema } : undefined);
  const events: Record<string, number> = {};
  const tools: string[] = [];
  let text = "";
  for await (const ev of stream as AsyncIterable<any>) {
    const key = ev.type + (ev.item?.type ? `:${ev.item.type}` : "");
    events[key] = (events[key] ?? 0) + 1;
    if (opts.log) appendFileSync(opts.log, JSON.stringify(ev) + "\n");
    if (ev.type === "item.completed" && ev.item.type === "command_execution") tools.push(`$ ${ev.item.command}`);
    if (ev.type === "item.completed" && ev.item.type === "agent_message") text = ev.item.text;
    if (ev.type === "turn.failed") throw new Error(`Codex a échoué : ${ev.error?.message}`);
  }
  let output: any;
  try { output = opts.outputSchema ? JSON.parse(text) : undefined; } catch { /* texte non JSON */ }
  return { harness: "codex", text, output, events, tools, ms: Date.now() - t0 };
}

/** Commande déterministe, sans shell. */
export function script(cmd: string, args: string[], cwd: string) {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", timeout: 600_000 });
  return { ok: r.status === 0, code: r.status, stdout: r.stdout.slice(-4000), stderr: r.stderr.slice(-4000) };
}

/** Ce que reçoit chaque fichier de workflow : pas de chemin d'import à connaître. */
export type Aio = {
  project: string;
  root: string;
  inngest: typeof inngest;
  claude: typeof claude;
  codex: typeof codex;
  script: typeof script;
  log: (file: string, line: string) => void;
};

export function aioFor(project: string, root: string): Aio {
  return {
    project, root, inngest, claude, codex, script,
    log: (file, line) => appendFileSync(join(root, file), `${new Date().toISOString()} ${line}\n`),
  };
}
