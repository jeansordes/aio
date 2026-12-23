// aio web view: runs over their workflow graph (spec 06.08.02). No dependency; text only through textContent.
"use strict";

const main = document.getElementById("main");
const live = document.getElementById("live");
const SYMBOLS = { pending: "·", running: "▶", waiting: "‖", completed: "✓", failed: "✗", cancelled: "⊘", skipped: "–" };
/** Steps whose details are open survive the refreshes. */
const open = new Set();
let timer;

function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children.flat()) {
    if (child === undefined || child === null || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

async function get(url) {
  const response = await fetch(url, { headers: { Accept: "application/json" } });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `${response.status} ${response.statusText}`);
  return data;
}

function duration(from, to) {
  const start = Date.parse(from || "");
  if (Number.isNaN(start)) return "";
  const seconds = Math.max(0, Math.floor(((to ? Date.parse(to) : Date.now()) - start) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(seconds / 3600)}h${String(Math.floor((seconds % 3600) / 60)).padStart(2, "0")}m`;
}

function time(iso) {
  const date = new Date(iso || "");
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString(undefined, { dateStyle: "short", timeStyle: "medium" });
}

/** Workflow files live in <project>/.aio/workflows/: the project is already in the key. */
const shortFile = (file) => (file.includes("/.aio/") ? file.slice(file.lastIndexOf("/.aio/") + 1) : file);
const runStatus = (view) => (view.pending.length ? "waiting" : view.run.status);
const pill = (status) => el("span", { class: `pill ${status}` }, status);

/** The engine UI may be addressed as loopback by the daemon: use the host this page came from. */
function engineLink(url) {
  try {
    const target = new URL(url);
    if (["127.0.0.1", "localhost", "0.0.0.0"].includes(target.hostname)) target.hostname = location.hostname;
    return target.href;
  } catch {
    return url;
  }
}

// ---- Graph -------------------------------------------------------------------------------------

function stepNode(node, run) {
  const key = `${node.id}@${node.line}`;
  const info = run
    ? [node.runs > 1 && `×${node.runs}`, node.attempts > 1 && `${node.attempts} attempts`, node.startedAt && duration(node.startedAt, node.endedAt)]
        .filter(Boolean).join(" · ")
    : "";
  const details = el("details", {
    class: `step s-${run ? node.state : "pending"}`,
    open: open.has(key),
    ontoggle: (event) => (event.target.open ? open.add(key) : open.delete(key)),
  },
    el("summary", {},
      el("span", { class: "sym" }, run ? SYMBOLS[node.state] : "·"),
      el("code", { class: "id" }, node.id),
      el("span", { class: "kind" }, node.detail ? `${node.helper} · ${node.detail}` : node.helper),
      info && el("span", { class: "info" }, info)),
    el("div", { class: "more" },
      el("div", {}, `line ${node.line}`, run && node.state ? ` · ${node.state}` : ""),
      node.startedAt && el("div", {}, `started ${time(node.startedAt)}`, node.endedAt ? ` · ended ${time(node.endedAt)}` : ""),
      node.outcome && el("div", { class: "outcome" }, node.outcome)));
  return details;
}

function branchNode(node, run, ended) {
  const plain = node.arms.every((arm) => arm.label === "then" || arm.label === "else");
  const arms = plain ? node.arms : node.arms.filter((arm) => arm.nodes.length);
  const someTaken = node.arms.some((arm) => arm.taken);
  return el("section", { class: `branch s-${run ? node.state : "pending"}` },
    el("header", {}, el("span", {}, "◇"), el("b", {}, plain ? `if ${node.label}` : node.label)),
    el("div", { class: "arms" }, arms.map((arm) => {
      // A run that ended without running either arm went through the empty one.
      const taken = run && (arm.taken || (ended && !someTaken && !arm.nodes.length && plain));
      const dim = run && !taken && (someTaken || ended);
      return el("div", { class: `arm${taken ? " taken" : ""}${dim ? " dim" : ""}` },
        el("div", { class: "label" }, plain ? (arm.label === "then" ? "yes" : "no") : arm.label),
        arm.nodes.length ? flow(arm.nodes, run, ended) : el("div", { class: "empty" }, "nothing"));
    })));
}

function loopNode(node, run, ended) {
  const info = [node.parallel && "parallel", run && node.iterations && `×${node.iterations}`].filter(Boolean).join(" · ");
  return el("section", { class: `loop s-${run ? node.state : "pending"}` },
    el("header", {}, el("span", {}, "↻"), el("b", {}, node.label), info && el("span", {}, info)),
    flow(node.body, run, ended));
}

function flow(nodes, run, ended) {
  return el("div", { class: "flow" }, nodes.map((node) =>
    node.kind === "step" ? stepNode(node, run) : node.kind === "loop" ? loopNode(node, run, ended) : branchNode(node, run, ended)));
}

function warnings(list, file) {
  if (!list || !list.length) return null;
  return [el("h2", {}, "What the graph may not show"),
    el("ul", { class: "warnings" }, list.map((w) => el("li", {}, typeof w === "string" ? w : `${file}:${w.line}: ${w.message}`)))];
}

function stepTable(steps) {
  return el("div", { class: "table-wrap" }, el("table", {},
    el("tr", {}, el("th", {}, "Status"), el("th", {}, "Step"), el("th", {}, "Duration"), el("th", {}, "Detail")),
    steps.map((step) => el("tr", {},
      el("td", {}, pill(step.status)),
      el("td", {}, el("code", {}, step.name || "(in progress)")),
      el("td", {}, duration(step.startedAt, step.endedAt)),
      el("td", {}, [step.attempts > 1 ? `${step.attempts} attempts` : "", step.detail || ""].filter(Boolean).join(", "))))));
}

// ---- Pages -------------------------------------------------------------------------------------

function runsTable(runs) {
  if (!runs.length) return el("p", { class: "muted" }, "No run yet.");
  return el("div", { class: "table-wrap" }, el("table", {},
    el("tr", {}, el("th", {}, "Status"), el("th", {}, "Workflow"), el("th", {}, "Started"), el("th", {}, "Duration")),
    runs.map((run) => el("tr", {},
      el("td", {}, pill(run.status)),
      el("td", {}, el("a", { href: `/runs/${encodeURIComponent(run.id)}` }, run.workflow)),
      el("td", {}, time(run.startedAt || run.queuedAt)),
      el("td", {}, duration(run.startedAt || run.queuedAt, run.endedAt))))));
}

async function homePage() {
  const [{ workflows }, { runs }] = await Promise.all([get("/api/workflows"), get("/api/runs?limit=30")]);
  document.title = "aio runs";
  return {
    content: [
      el("h2", {}, "Workflows"),
      workflows.length
        ? el("div", { class: "cards" }, workflows.map((w) => el("a", { class: "card", href: `/workflows/${w.key.split("/").map(encodeURIComponent).join("/")}` },
            el("code", {}, w.key), el("small", {}, shortFile(w.file)), w.warnings.length ? el("small", {}, `${w.warnings.length} graph warning(s)`) : null)))
        : el("p", { class: "muted" }, "No workflow loaded. See: aio daemon status"),
      el("h2", {}, "Recent runs"),
      runsTable(runs),
    ],
    refresh: runs.some((run) => run.status === "running" || run.status === "queued") ? 3000 : 10000,
  };
}

async function workflowPage(project, id) {
  const key = `${project}/${id}`;
  const [{ graph }, { runs }] = await Promise.all([
    get(`/api/workflows/${encodeURIComponent(project)}/${encodeURIComponent(id)}`),
    get(`/api/runs?limit=15&workflow=${encodeURIComponent(key)}`),
  ]);
  document.title = `${key} · aio`;
  return {
    content: [
      el("div", { class: "crumbs" }, el("a", { href: "/" }, "aio"), " / workflow"),
      el("h1", {}, key),
      el("div", { class: "meta" }, el("span", { class: "mono" }, `${shortFile(graph.file)}:${graph.line || 1}`), el("span", {}, "read from the source, before any run")),
      el("h2", {}, "Graph"),
      graph.nodes.length ? flow(graph.nodes, false, false) : el("p", { class: "muted" }, "No step found in the source."),
      warnings(graph.warnings, graph.file),
      el("h2", {}, "Recent runs"),
      runsTable(runs),
    ],
    refresh: 10000,
  };
}

async function runPage(runId) {
  const { view, graph, ended, engineUrl } = await get(`/api/runs/${encodeURIComponent(runId)}`);
  const { run, pending, output } = view;
  const status = runStatus(view);
  document.title = `${status} · ${run.workflow} · aio`;
  const [project, ...rest] = run.workflow.split("/");
  const result = run.status === "failed"
    ? [el("h2", {}, "Error"), el("div", { class: "box fail" }, el("pre", {}, (output && (output.message || (output.error && output.error.message))) || JSON.stringify(output, null, 2) || "unknown"))]
    : run.status === "completed" && output !== undefined
      ? [el("h2", {}, "Output"), el("div", { class: "box" }, el("pre", {}, typeof output === "string" ? output : JSON.stringify(output, null, 2)))]
      : [];
  return {
    content: [
      el("div", { class: "crumbs" }, el("a", { href: "/" }, "aio"), " / ", el("a", { href: `/workflows/${encodeURIComponent(project)}/${encodeURIComponent(rest.join("/"))}` }, run.workflow), " / run"),
      el("h1", {}, run.workflow),
      el("div", { class: "meta" },
        pill(status),
        el("span", { class: "mono" }, run.id),
        el("span", {}, `started ${time(run.startedAt || run.queuedAt)}`),
        el("span", {}, duration(run.startedAt || run.queuedAt, run.endedAt)),
        el("a", { href: engineLink(engineUrl), target: "_blank", rel: "noopener" }, "engine trace ↗")),
      pending.length ? [el("h2", {}, "Waiting for you"), pending.map((request) => el("div", { class: "box wait" },
        el("div", {}, el("b", {}, request.kind === "approval" ? "Approval" : "Question"), ` · ${request.stepId}`),
        el("p", {}, request.message),
        el("pre", {}, request.kind === "approval"
          ? `aio approve ${run.id} ${request.stepId}\naio reject ${run.id} ${request.stepId}`
          : `aio answer ${run.id} ${request.stepId} "..."`)))] : null,
      el("h2", {}, "Steps"),
      graph ? flow(graph.nodes, true, ended) : view.steps.length ? stepTable(view.steps) : el("p", { class: "muted" }, "No step yet."),
      graph && graph.others.length ? [el("h2", {}, "Steps outside the graph"), stepTable(graph.others)] : null,
      graph ? warnings(graph.warnings, graph.file) : null,
      result,
    ],
    refresh: ended ? 0 : 2000,
  };
}

async function render() {
  clearTimeout(timer);
  const path = location.pathname;
  let page;
  try {
    const run = /^\/runs\/([^/]+)$/.exec(path);
    const workflow = /^\/workflows\/([^/]+)\/([^/]+)$/.exec(path);
    page = run ? await runPage(decodeURIComponent(run[1]))
      : workflow ? await workflowPage(decodeURIComponent(workflow[1]), decodeURIComponent(workflow[2]))
      : await homePage();
  } catch (error) {
    page = { content: [el("div", { class: "box fail" }, el("pre", {}, error.message))], refresh: 5000 };
  }
  const scroll = window.scrollY;
  main.replaceChildren(...[page.content].flat(3).filter(Boolean));
  window.scrollTo(0, scroll);
  live.hidden = !(page.refresh && page.refresh <= 3000);
  if (page.refresh) timer = setTimeout(render, page.refresh);
}

render();
