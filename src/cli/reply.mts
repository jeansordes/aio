// aio approve, aio reject and aio answer (spec 06.04.01).
import { userInfo } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { connectDaemon, type Client } from "../client/api.mts";
import { clean, pendingLines } from "../client/format.mts";
import { loadRunView, type Pending, type RunView } from "../client/view.mts";
import { ANSWER_EVENT, APPROVAL_EVENT, type AnswerEventData, type ApprovalEventData } from "../events.mts";
import { parseArgs } from "./args.mts";
import type { CliContext } from "./main.mts";

export const APPROVE_USAGE = `Usage: aio approve <run> [step] [-m <comment>]
Approve a pending approval. The step may be omitted when only one is pending.`;
export const REJECT_USAGE = `Usage: aio reject <run> [step] [-m <comment>]
Reject a pending approval. The step may be omitted when only one is pending.`;
export const ANSWER_USAGE = `Usage: aio answer <run> [step] <text>
Answer a pending question. The step may be omitted when only one is pending.`;

const userName = (env: NodeJS.ProcessEnv): string => {
  try {
    return userInfo().username;
  } catch {
    return env.USER ?? "cli";
  }
};

export function selectRequest(view: RunView, kind: Pending["kind"], stepId: string | undefined): Pending {
  const { run, pending } = view;
  const candidates = pending.filter((p) => p.kind === kind && (stepId === undefined || p.stepId === stepId));
  if (candidates.length === 1) return candidates[0]!;
  const listed = pending.length ? `\nPending:\n${pendingLines(run.id, pending).join("\n")}` : "";
  if (candidates.length) throw new Error(`Run ${run.id} has several pending ${kind}s: give the step.${listed}`);
  const what = stepId === undefined ? `no pending ${kind}` : `no pending ${kind} "${clean(stepId)}"`;
  throw new Error(`Run ${run.id} (${run.status}) has ${what}.${listed}`);
}

/** Waits until the run listens for the reply (an earlier event would be lost), sends it, confirms. */
async function reply(
  client: Client,
  runId: string,
  kind: Pending["kind"],
  stepId: string | undefined,
  send: (stepId: string) => Promise<unknown>,
  waitMs: number,
): Promise<{ stepId: string; received: boolean }> {
  let deadline = Date.now() + waitMs;
  let request = selectRequest(await loadRunView(client, runId), kind, stepId);
  while (!request.ready) {
    if (Date.now() > deadline) throw new Error(`Run ${runId} is not waiting for "${request.stepId}" yet. Try again.`);
    await sleep(200);
    request = selectRequest(await loadRunView(client, runId), kind, request.stepId);
  }
  await send(request.stepId);
  deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await sleep(200);
    const { pending } = await loadRunView(client, runId);
    if (!pending.some((p) => p.stepId === request.stepId && p.ready)) return { stepId: request.stepId, received: true };
  }
  return { stepId: request.stepId, received: false };
}

async function decide(decision: ApprovalEventData["decision"], usage: string, args: string[], context: CliContext): Promise<number> {
  const { positionals, values, help } = parseArgs(args, usage, { values: ["-m", "--comment"] });
  if (help) return context.write(usage), 0;
  const [runId, stepId, ...rest] = positionals;
  if (!runId || rest.length) throw new Error(usage);
  const comment = values.get("-m") ?? values.get("--comment");
  const client = connectDaemon(context.dataDir);
  const sent = await reply(
    client,
    runId,
    "approval",
    stepId,
    (id) => client.send(APPROVAL_EVENT, { runId, stepId: id, decision, ...(comment !== undefined && { comment }), by: userName(context.env) } satisfies ApprovalEventData),
    context.waitMs ?? 10_000,
  );
  const done = `${decision === "approve" ? "Approved" : "Rejected"} "${clean(sent.stepId)}" of run ${runId}.`;
  context.write(sent.received ? done : `${done} The run has not resumed yet; see: aio status ${runId}`);
  return 0;
}

export const approveCommand = (args: string[], context: CliContext) => decide("approve", APPROVE_USAGE, args, context);
export const rejectCommand = (args: string[], context: CliContext) => decide("reject", REJECT_USAGE, args, context);

export async function answerCommand(args: string[], context: CliContext): Promise<number> {
  const { positionals, help } = parseArgs(args, ANSWER_USAGE);
  if (help) return context.write(ANSWER_USAGE), 0;
  const [runId, ...rest] = positionals;
  if (!runId || rest.length < 1 || rest.length > 2) throw new Error(`${ANSWER_USAGE}\nQuote an answer containing spaces.`);
  const answer = rest.at(-1)!;
  const stepId = rest.length === 2 ? rest[0] : undefined;
  const client = connectDaemon(context.dataDir);
  const sent = await reply(
    client,
    runId,
    "question",
    stepId,
    (id) => client.send(ANSWER_EVENT, { runId, stepId: id, answer, by: userName(context.env) } satisfies AnswerEventData),
    context.waitMs ?? 10_000,
  );
  const done = `Answered "${clean(sent.stepId)}" of run ${runId}.`;
  context.write(sent.received ? done : `${done} The run has not resumed yet; see: aio status ${runId}`);
  return 0;
}
