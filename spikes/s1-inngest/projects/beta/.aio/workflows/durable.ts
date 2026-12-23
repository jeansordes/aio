// Critère 3 : 6 étapes de 20 s ; chaque exécution d'étape est tracée pour détecter les rejeux après un kill -9.
import type { Aio } from "../../../../aio.ts";

export default (aio: Aio) =>
  aio.inngest.createFunction(
    { id: `${aio.project}-durable`, triggers: [{ event: `aio/run.${aio.project}-durable` }] },
    async ({ event, step }) => {
      const out: number[] = [];
      for (let i = 1; i <= 6; i++) {
        out.push(
          await step.run(`step-${i}`, async () => {
            aio.log("durable.log", `${event.data.tag} step-${i} START`);
            await new Promise((r) => setTimeout(r, 20_000));
            aio.log("durable.log", `${event.data.tag} step-${i} END`);
            return i;
          }),
        );
      }
      return { tag: event.data.tag, out };
    },
  );
