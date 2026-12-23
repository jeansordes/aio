// Critère 2 : une seule étape qui dure longtemps (simule une session d'agent de 30 min et plus).
import type { Aio } from "../../../../aio.ts";

export default (aio: Aio) =>
  aio.inngest.createFunction(
    { id: `${aio.project}-long`, triggers: [{ event: `aio/run.${aio.project}-long` }] },
    async ({ event, step }) => {
      const minutes = Number(event.data.minutes ?? 35);
      const r = await step.run("long-step", async () => {
        aio.log("long.log", `START (${minutes} min)`);
        for (let m = 1; m <= minutes; m++) {
          await new Promise((res) => setTimeout(res, 60_000));
          aio.log("long.log", `minute ${m}`);
        }
        aio.log("long.log", "END");
        return { minutes };
      });
      await step.run("after", () => ({ ok: true }));
      return r;
    },
  );
