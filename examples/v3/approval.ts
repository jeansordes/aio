// An agent prepares, a human approves, then the final command runs.
//
//   aio run approval '{"command":["git","status","--short"]}'
//   aio reply <run> approve   (or press a on the run in aio)
import type { WorkflowModule } from "@jeansordes/aio";

type Input = { command: string[] };

function parseInput(input: unknown): Input {
  const { command = ["git", "status", "--short"] } = (input ?? {}) as Record<string, unknown>;
  if (!Array.isArray(command) || !command.length || !command.every((part) => typeof part === "string" && part)) {
    throw new Error('command must be a list such as ["git","push"]');
  }
  return { command: command as string[] };
}

const approval: WorkflowModule = (aio) =>
  aio.workflow(
    "approval",
    { description: "Summarize the pending changes and wait for approval before a command", input: parseInput },
    async ({ input, agent, approve, script }) => {
      const summary = await agent("summarize", "low", "Summarize the uncommitted changes of this project. Change nothing.", {
        permissionMode: "read-only",
      });
      const decision = await approve("final", {
        message: `${summary.text}\n\nRun "${input.command.join(" ")}"?`,
      });
      if (decision.decision !== "approve") return { ran: false, decision: decision.decision };
      const [command, ...args] = input.command;
      const result = await script("run", command!, args);
      return { ran: true, ok: result.ok, output: result.stdout };
    },
  );

export default approval;
