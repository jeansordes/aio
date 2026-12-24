// aio mcp: aio as an MCP server on stdio (spec 08.04.00), started by an MCP client.
import { readFileSync } from "node:fs";
import { serveMcp } from "../mcp/server.mts";
import { parseArgs } from "./args.mts";
import type { CliContext } from "./main.mts";

export const MCP_USAGE = `Usage: aio mcp [--allow-reply]
Serve aio to an MCP client (Claude Code, Codex, Claude Desktop…) on stdin and stdout: overview,
runs, live following (aio_wait), logs, graphs, start and cancel. With --allow-reply, the agent
may also approve, reject and answer in your name (aio_reply). Example: claude mcp add aio -- aio mcp`;

function packageVersion(): string {
  try {
    return (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }).version;
  } catch {
    return "0.0.0";
  }
}

export async function mcpCommand(args: string[], context: CliContext): Promise<number> {
  const { positionals, flags, help } = parseArgs(args, MCP_USAGE, { flags: ["--allow-reply"] });
  if (help) return context.write(MCP_USAGE), 0;
  if (positionals.length) throw new Error(MCP_USAGE);
  await serveMcp(
    context.aio(),
    { cwd: context.cwd, version: packageVersion(), allowReply: flags.has("--allow-reply") },
    context.mcpInput ?? process.stdin,
    context.mcpOutput ?? process.stdout,
  );
  return 0;
}
