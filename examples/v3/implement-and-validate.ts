// TypeScript version of examples/review.yaml: implement TASK.md, run the tests, validate
// independently, and correct until it passes, a bounded number of times.
//
//   aio run implement-and-validate '{"testCommand":["npm","test"]}'
import type { WorkflowModule } from "@jeansordes/aio";

type Input = { maxRounds: number; testCommand: string[] };

function parseInput(input: unknown): Input {
  const { maxRounds = 5, testCommand = ["npm", "test"] } = (input ?? {}) as Record<string, unknown>;
  if (typeof maxRounds !== "number" || !Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > 20) {
    throw new Error("maxRounds must be a whole number from 1 to 20");
  }
  if (!Array.isArray(testCommand) || !testCommand.length || !testCommand.every((part) => typeof part === "string" && part)) {
    throw new Error('testCommand must be a list such as ["npm","test"]');
  }
  return { maxRounds, testCommand: testCommand as string[] };
}

/** Fails the run for good: a plain error would be retried. */
const stop = (message: string) => Object.assign(new Error(message), { name: "NonRetriableError" });

const implementAndValidate: WorkflowModule = (aio) =>
  aio.workflow(
    "implement-and-validate",
    { description: "Implement TASK.md, test it and have it validated", input: parseInput },
    async ({ input, agent, script, validate, ask }) => {
      const [command, ...args] = input.testCommand;
      let feedback = "";

      for (let round = 1; round <= input.maxRounds; round++) {
        await agent(`implement-${round}`, "mid", `Implement TASK.md.${feedback && `\n\nCorrect these problems:\n${feedback}`}`);
        const tests = await script(`test-${round}`, command!, args);
        const review = await validate(`validate-${round}`, {
          profile: "low",
          criteria: ["The behavior described in TASK.md is implemented and relevant tests pass."],
          context: { command: input.testCommand, ok: tests.ok, stdout: tests.stdout, stderr: tests.stderr },
        });
        if (review.allSatisfied && tests.ok) return { rounds: round, criteria: review.criteria };

        feedback = review.criteria
          .filter((c) => c.status !== "satisfied")
          .map((c) => `- ${c.evidence}`)
          .join("\n");
        if (!tests.ok) feedback += `\nTest output:\n${`${tests.stdout}\n${tests.stderr}`.slice(-4000)}`;
        if (review.indeterminate) {
          const reply = await ask(`clarify-${round}`, {
            question: `The validator could not verify the work. What should it know?\n${feedback}`,
          });
          if (reply.timedOut) throw stop("No answer to the question in time.");
          feedback += `\nFrom the user: ${reply.answer}`;
        }
      }
      throw stop(`Not validated after ${input.maxRounds} round(s):\n${feedback}`);
    },
  );

export default implementAndValidate;
