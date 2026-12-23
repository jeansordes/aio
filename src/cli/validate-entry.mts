// Child process of `aio run`: loads one project's workflows and checks the input against the schema,
// so that module code of a project never runs inside the CLI process.
import { Inngest } from "inngest";
import { loadWorkflows } from "../worker/load.mts";
import { definitionOf } from "../workflow/define.mts";

export type ValidateRequest = { project: { name: string; root: string }; event: string; input: unknown; dataDir: string };
export type ValidateReply = { valid: true } | { valid: false; message: string };

process.once("message", async (request: ValidateRequest) => {
  let reply: ValidateReply;
  try {
    const { functions, errors } = await loadWorkflows([request.project], new Inngest({ id: "aio" }), request.dataDir);
    const definition = functions.map(definitionOf).find((d) => d?.event === request.event);
    if (!definition) throw new Error(errors.map((e) => `${e.file}: ${e.message}`).join("\n") || "Workflow not found in the project.");
    definition.validate(request.input);
    reply = { valid: true };
  } catch (error) {
    reply = { valid: false, message: error instanceof Error ? error.message : String(error) };
  }
  process.send!(reply, () => process.exit(0));
});
