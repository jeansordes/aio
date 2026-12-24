// What a run is doing, read from its Inngest trace: steps, and the human requests it waits on.
import { errorMessage, isEnded, RunNotFoundError, type Pending, type Run, type RunView, type StepView } from "../../core/engine.mts";
import { PENDING_STEP_PREFIX, type PendingRequest } from "../../events.mts";
import type { InngestApi, Span } from "./client.mts";

const INTERNAL_STEPS = new Set(["aio-run-start"]);
const WAIT = "WAIT_FOR_EVENT";
/** Wait of the n-th reminder of a request (workflow/human.mts). */
const REMINDER_WAIT = /^(.+):remind-(\d+)$/;

/** One span per step: retries of a step share its hashed ID. */
function stepSpans(root: Span | undefined): { span: Span; attempts: number }[] {
  const steps = new Map<string, { span: Span; attempts: number }>();
  for (const [index, span] of (root?.children ?? []).entries()) {
    // Other spans without an operation are the engine's own (finalization).
    if (!span.stepOp && span.name !== "Execution") continue;
    const key = span.stepId ?? `#${index}`;
    const attempts = Math.max(span.children?.length ?? 1, steps.get(key)?.attempts ?? 1);
    steps.set(key, { span, attempts });
  }
  return [...steps.values()];
}

function detail(span: Span): string | undefined {
  if (span.stepOp === WAIT && span.status === "COMPLETED") {
    const data = (span.output as { data?: Record<string, unknown> } | null | undefined)?.data;
    if (!data) return "timed out";
    const by = data.by ? ` by ${data.by}` : "";
    if (typeof data.decision === "string") {
      return `${data.decision === "approve" ? "approved" : "rejected"}${by}${data.comment ? `: ${data.comment}` : ""}`;
    }
    if (typeof data.answer === "string") return `answered${by}: ${data.answer}`;
    return undefined;
  }
  return span.status === "FAILED" ? errorMessage(span.output) : undefined;
}

export function analyzeTrace(run: Run, root: Span | undefined): Pick<RunView, "steps" | "pending"> {
  const ended = isEnded(run.status);
  const spans = stepSpans(root);
  const steps: StepView[] = [];
  const requests = new Map<string, { records: PendingRequest[]; answered: number; waiting: boolean }>();
  /** Index in `steps` of the latest wait of each request. */
  const lastWait = new Map<string, number>();
  const requestOf = (stepId: string) => {
    let entry = requests.get(stepId);
    if (!entry) requests.set(stepId, (entry = { records: [], answered: 0, waiting: false }));
    return entry;
  };

  for (const { span, attempts } of spans) {
    if (span.name.startsWith(PENDING_STEP_PREFIX)) {
      const record = span.output as PendingRequest | undefined;
      if (span.status === "COMPLETED" && record?.stepId) requestOf(record.stepId).records.push(record);
      continue;
    }
    if (INTERNAL_STEPS.has(span.name)) continue;
    let status = (span.status ?? "running").toLowerCase();
    if (span.stepOp === WAIT) {
      // The waits of a request: its own, then one per reminder (`<id>:remind-<n>`), which goes on with it.
      const reminder = REMINDER_WAIT.exec(span.name);
      const base = reminder ? reminder[1]! : span.name;
      const entry = requestOf(base);
      if (reminder) {
        const before = lastWait.get(base);
        if (before !== undefined) steps[before]!.detail = "no reply yet, reminded";
      }
      lastWait.set(base, steps.length);
      const timedOut = status !== "waiting" && !(span.output as { data?: unknown } | null | undefined)?.data;
      const planned = entry.records.at(-1)?.reminders ?? 0;
      // A wait that timed out with reminders still planned does not close the request.
      const final = !(timedOut && (reminder ? Number(reminder[2]) : 0) < planned);
      entry.waiting = status === "waiting";
      if (status !== "waiting" && final) entry.answered += 1;
    }
    // The engine leaves unfinished spans as they were when a run is cancelled.
    if (ended && (status === "waiting" || status === "running")) status = run.status;
    steps.push({
      name: span.stepOp ? span.name : undefined,
      status,
      startedAt: span.startedAt ?? span.queuedAt,
      endedAt: span.endedAt,
      attempts,
      detail: detail(span),
    });
  }

  const pending: Pending[] = [];
  if (!ended) {
    for (const { records, answered, waiting } of requests.values()) {
      if (records.length > answered) pending.push({ ...records.at(-1)!, ready: waiting });
    }
  }
  return { steps, pending };
}

export async function inspectRun(client: InngestApi, runId: string): Promise<RunView> {
  const run = await client.getRun(runId);
  if (!run) throw new RunNotFoundError(runId);
  const root = await client.trace(runId);
  const view: RunView = { run, ...analyzeTrace(run, root) };
  if (run.status === "completed" || run.status === "failed") view.output = (await client.output(runId)) ?? root?.output;
  return view;
}
