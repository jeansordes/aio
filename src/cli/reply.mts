// aio reply: approve, reject or answer a pending request (spec 08.02.00).
import type { Reply } from "../app/service.mts";
import { clean } from "../ui/format.mts";
import { parseArgs } from "./args.mts";
import type { CliContext } from "./main.mts";

export const REPLY_USAGE = `Usage: aio reply <run> approve|reject [-m <comment>] [--step <step>]
       aio reply <run> answer <text> [--step <step>]
Reply to a pending approval or question. --step is needed only when several are pending.`;

export async function replyCommand(args: string[], { aio, write }: CliContext): Promise<number> {
  const { positionals, values, help } = parseArgs(args, REPLY_USAGE, { values: ["-m", "--comment", "--step"] });
  if (help) return write(REPLY_USAGE), 0;
  const [runId, action, ...rest] = positionals;
  const comment = values.get("-m") ?? values.get("--comment");
  let reply: Reply;
  if ((action === "approve" || action === "reject") && !rest.length) {
    reply = { kind: "approval", decision: action, ...(comment !== undefined && { comment }) };
  } else if (action === "answer" && rest.length === 1 && comment === undefined) {
    reply = { kind: "question", answer: rest[0]! };
  } else {
    throw new Error(action === "answer" ? `${REPLY_USAGE}\nQuote an answer containing spaces.` : REPLY_USAGE);
  }
  const sent = await aio().reply(runId!, reply, values.get("--step"));
  const verb = action === "approve" ? "Approved" : action === "reject" ? "Rejected" : "Answered";
  const done = `${verb} "${clean(sent.stepId)}" of run ${runId}.`;
  write(sent.received ? done : `${done} The run has not resumed yet; see: aio status ${runId}`);
  return 0;
}
