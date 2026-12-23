// Mini-CLI du spike : lancer un workflow, approuver, consulter un run via l'API du serveur.
import { inngest } from "./aio.ts";

const [cmd, ...args] = process.argv.slice(2);
const base = process.env.INNGEST_BASE_URL ?? "http://127.0.0.1:8288";
const auth = { Authorization: `Bearer ${process.env.INNGEST_SIGNING_KEY}` };

async function api(path: string) {
  const r = await fetch(base + path, { headers: auth });
  return { status: r.status, body: await r.json().catch(() => null) };
}

if (cmd === "run") {
  const [workflow, json] = args;
  const { ids } = await inngest.send({ name: `aio/run.${workflow}`, data: JSON.parse(json ?? "{}") });
  console.log(ids[0]);
} else if (cmd === "approve") {
  const [token, by = "cli"] = args;
  const { ids } = await inngest.send({ name: "aio/approved", data: { token, by } });
  console.log(`approbation envoyée (${ids[0]})`);
} else if (cmd === "runs") {
  console.log(JSON.stringify(await api(`/v1/events/${args[0]}/runs`), null, 2));
} else if (cmd === "run-status") {
  console.log(JSON.stringify(await api(`/v1/runs/${args[0]}`), null, 2));
} else {
  console.log("usage: bun cli.ts run <workflow> [json] | approve <token> [by] | runs <eventId> | run-status <runId>");
}
