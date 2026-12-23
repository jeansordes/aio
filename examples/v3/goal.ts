// The Goal template (v2 "Goal" mode): action, tests, independent validation with evidence, and a
// correction loop that ends only when every success criterion is satisfied.
//
//   aio run goal '{"objective":"Add a --json flag","criteria":["aio ls --json prints JSON","Tests pass"],"testCommand":["npm","test"]}'
import type { WorkflowModule } from "@jeansordes/aio";

type Goal = {
  objective: string;
  criteria: string[];
  /** Rounds of corrections before asking you whether to go on. Default 5. */
  maxRounds: number;
  /** Command and arguments, run without a shell after each action. */
  testCommand: string[] | undefined;
};

const texts = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string" && item.trim() !== "");

function parseGoal(input: unknown): Goal {
  const { objective, criteria, maxRounds = 5, testCommand } = (input ?? {}) as Record<string, unknown>;
  if (typeof objective !== "string" || !objective.trim()) throw new Error("objective must be a non-empty text");
  if (!texts(criteria)) throw new Error("criteria must be a non-empty list of texts");
  if (typeof maxRounds !== "number" || !Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > 20) {
    throw new Error("maxRounds must be a whole number from 1 to 20");
  }
  if (testCommand !== undefined && !texts(testCommand)) {
    throw new Error('testCommand must be a list such as ["npm","test"]');
  }
  return { objective, criteria, maxRounds, testCommand };
}

/** Fails the run for good: a plain error would be retried. */
const stop = (message: string) => Object.assign(new Error(message), { name: "NonRetriableError" });

const goal: WorkflowModule = (aio) =>
  aio.workflow(
    "goal",
    { description: "Work on an objective until every success criterion is verified", input: parseGoal },
    async ({ input, runId, agent, script, validate, approve, ask }) => {
      const { objective, criteria, maxRounds, testCommand } = input;
      const numbered = criteria.map((criterion, i) => `${i + 1}. ${criterion}`).join("\n");
      /** What the next action has to correct. */
      let feedback: string[] = [];
      /** What you said during the run: given to the agent and to the validator. */
      const guidance: string[] = [];
      let budget = maxRounds;

      const askGuidance = async (stepId: string, question: string) => {
        const reply = await ask(stepId, {
          question: `${question}\n\nAnswer with guidance to continue (aio reply ${runId} answer "..."), or "stop".`,
        });
        if (reply.timedOut) throw stop("Goal not reached: no answer to the question in time.");
        if (reply.answer.trim().toLowerCase() === "stop") throw stop("Goal not reached: stopped by the user.");
        guidance.push(reply.answer);
      };

      for (let round = 1; ; round++) {
        await agent(
          `action-${round}`,
          "mid",
          [
            `Objective:\n${objective}`,
            `It is complete only when every one of these criteria is satisfied:\n${numbered}`,
            guidance.length ? `Guidance from the user:\n${guidance.join("\n")}` : "",
            feedback.length ? `An independent check found these problems. Correct them:\n${feedback.join("\n\n")}` : "",
          ]
            .filter(Boolean)
            .join("\n\n"),
        );

        const [command, ...args] = testCommand ?? [];
        const tests = command === undefined ? undefined : await script(`test-${round}`, command, args);

        // The validator is a separate read-only agent: it cannot run commands, so it gets the output.
        const review = await validate(`validate-${round}`, {
          criteria,
          prompt: `The objective of the work was:\n${objective}`,
          context: {
            ...(tests && { tests: { command: testCommand, ok: tests.ok, exitCode: tests.exitCode, stdout: tests.stdout, stderr: tests.stderr } }),
            ...(guidance.length && { statementsFromTheUser: guidance }),
          },
        });

        const testsOk = tests?.ok ?? true;
        if (review.allSatisfied && testsOk) return { rounds: round, criteria: review.criteria };

        const unmet = review.criteria.filter((c) => c.status !== "satisfied");
        const failed = unmet.filter((c) => c.status === "not_satisfied");
        feedback = unmet.map((c) => `- ${c.criterion} (${c.status}): ${c.evidence}`);
        if (tests && !tests.ok) {
          feedback.push(`Test command "${testCommand!.join(" ")}" failed:\n${`${tests.stdout}\n${tests.stderr}`.slice(-4000)}`);
        }

        let asked = false;
        if (review.indeterminate) {
          asked = true;
          const list = unmet.map((c) => `- ${c.criterion} (${c.status}): ${c.evidence}`).join("\n");
          if (!failed.length && testsOk) {
            const decision = await approve(`confirm-${round}`, {
              message: `The validator could not verify:\n${list}\n\nApprove only if you checked these yourself. Reject with -m to say what to do.`,
            });
            if (decision.decision === "approve") {
              return { rounds: round, criteria: review.criteria, confirmedBy: decision.by };
            }
            if (decision.decision === "timeout") throw stop("Goal not reached: no confirmation in time.");
            if (decision.comment) guidance.push(decision.comment);
          } else {
            await askGuidance(`clarify-${round}`, `Some criteria cannot be verified:\n${list}`);
          }
        }

        if (round >= budget) {
          if (!asked) await askGuidance(`rounds-${round}`, `Still not done after ${round} round(s):\n${feedback.join("\n")}`);
          budget += maxRounds;
        }
      }
    },
  );

export default goal;
