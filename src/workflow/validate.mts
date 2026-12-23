// Independent validation (spec 06.04.00): the prompt, the output schema and the check of the answer.
import { HarnessError, type JsonSchema } from "../harness/contract.mts";

export type CriterionStatus = "satisfied" | "not_satisfied" | "indeterminate";
export type CriterionResult = { criterion: string; status: CriterionStatus; evidence: string };

const STATUSES: readonly string[] = ["satisfied", "not_satisfied", "indeterminate"];

export const VALIDATION_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["criteria"],
  properties: {
    criteria: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["criterion", "status", "evidence"],
        properties: {
          criterion: { type: "string" },
          status: { type: "string", enum: STATUSES },
          evidence: { type: "string" },
        },
      },
    },
  },
};

export function validationPrompt(criteria: readonly string[], prompt?: string, context?: unknown): string {
  const sections = [
    "You are an independent validator. You did not do this work and you do not take any claim about it " +
      "on trust. Do not modify anything: you have read access only and cannot run tests.",
    "Inspect the actual files and the evidence given below, then judge every criterion:\n" +
      '- "satisfied": you verified it. The evidence names what you checked (file, line, output).\n' +
      '- "not_satisfied": the evidence says what is wrong and the specific corrections needed.\n' +
      '- "indeterminate": it cannot be verified from what you can read. The evidence says what is missing.',
  ];
  if (prompt) sections.push(prompt);
  if (context !== undefined) {
    const text = typeof context === "string" ? context : JSON.stringify(context, null, 2);
    sections.push(`Evidence collected by the workflow (such as the output of checks):\n${text}`);
  }
  sections.push(
    `Criteria:\n${criteria.map((criterion, i) => `${i + 1}. ${criterion}`).join("\n")}`,
    'Answer with JSON only: {"criteria":[{"criterion","status","evidence"}]}, with exactly one entry per ' +
      "criterion, in the order above, and each criterion copied word for word without its number.",
  );
  return sections.join("\n\n");
}

// Tolerates spacing, case, numbering and final punctuation, not another criterion.
const normalize = (text: string) =>
  text.replace(/\s+/g, " ").trim().replace(/^\d+[.)] /, "").replace(/[ .;]+$/, "").toLowerCase();

/** Throws HarnessError invalid_output, so the step is retried. Returns the criteria as written. */
export function checkValidation(output: unknown, criteria: readonly string[]): CriterionResult[] {
  const invalid = (message: string) =>
    new HarnessError("invalid_output", `Invalid validation: ${message}`, {
      diagnostic: `${message}\n${(JSON.stringify(output) ?? "").slice(-4000)}`,
    });
  const entries = (output as { criteria?: unknown } | undefined)?.criteria;
  if (!Array.isArray(entries)) throw invalid("no list of criteria");
  if (entries.length !== criteria.length) throw invalid(`${entries.length} entries for ${criteria.length} criteria`);
  return entries.map((entry: unknown, i) => {
    const { criterion, status, evidence } = (entry ?? {}) as Record<string, unknown>;
    const label = `entry ${i + 1}`;
    if (typeof criterion !== "string" || normalize(criterion) !== normalize(criteria[i]!)) {
      throw invalid(`${label} is not about criterion ${i + 1}`);
    }
    if (typeof status !== "string" || !STATUSES.includes(status)) throw invalid(`${label} has no valid status`);
    if (typeof evidence !== "string" || !evidence.trim()) throw invalid(`${label} has no evidence`);
    return { criterion: criteria[i]!, status: status as CriterionStatus, evidence };
  });
}
