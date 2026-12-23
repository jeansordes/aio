// Critères 1 et 6 : implémenter (Claude) → tests (script) → valider (Codex, lecture seule) → approbation humaine.
import type { Aio } from "../../../../aio.ts";

const criteria = [
  "greeting.js exporte une fonction greet(name) qui renvoie exactement « Bonjour, <name> ! »",
  "greeting.js ne contient aucune dépendance externe",
];

const validationSchema = {
  type: "object",
  additionalProperties: false,
  required: ["criteria", "allSatisfied"],
  properties: {
    allSatisfied: { type: "boolean" },
    criteria: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["criterion", "status", "evidence"],
        properties: {
          criterion: { type: "string" },
          status: { type: "string", enum: ["satisfied", "not_satisfied", "indeterminate"] },
          evidence: { type: "string" },
        },
      },
    },
  },
};

export default (aio: Aio) =>
  aio.inngest.createFunction(
    { id: `${aio.project}-implement`, triggers: [{ event: `aio/run.${aio.project}-implement` }] },
    async ({ event, step }) => {
      let validation: any;
      for (let i = 1; i <= 3; i++) {
        await step.run(`implement-${i}`, () =>
          aio.claude(
            `Dans le dossier courant, crée ou corrige greeting.js (module CommonJS) qui exporte greet(name) ` +
              `renvoyant exactement "Bonjour, " + name + " !". Aucune dépendance.` +
              (validation ? ` Retours du validateur précédent : ${JSON.stringify(validation)}` : ""),
            { cwd: aio.root, log: aio.root + "/claude-events.log" },
          ),
        );
        const tests = await step.run(`tests-${i}`, () =>
          aio.script("node", ["-e", `const a=require('assert');a.strictEqual(require('./greeting.js').greet('Ada'),'Bonjour, Ada !');console.log('ok')`], aio.root),
        );
        if (!tests.ok) continue;
        const v = await step.run(`validate-${i}`, () =>
          aio.codex(
            `Tu es un validateur indépendant. Ne modifie rien. Inspecte greeting.js et donne, pour chaque critère, ` +
              `un statut et une preuve précise. Critères : ${JSON.stringify(criteria)}`,
            { cwd: aio.root, outputSchema: validationSchema, log: aio.root + "/codex-events.log" },
          ),
        );
        validation = v.output;
        if (v.output?.allSatisfied) break;
      }

      const approval = await step.waitForEvent("human-approval", {
        event: "aio/approved",
        timeout: "1h",
        if: "async.data.token == event.data.token",
      });
      if (!approval) return { status: "approval-timeout", validation };

      await step.run("finalize", () => {
        aio.log("done.txt", `approuvé par ${approval.data.by}`);
        return { finalized: true };
      });
      return { status: "done", validation, approvedBy: approval.data.by };
    },
  );
