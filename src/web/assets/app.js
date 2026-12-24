// aio web view (spec 08.03.01): what the terminal UI shows, richer: runs over their workflow graph, a
// timeline, the live agent output and one-click replies. No dependency; text only through textContent.
"use strict";

const main = document.getElementById("main");
const live = document.getElementById("live");
const SYMBOLS = { pending: "·", running: "▶", waiting: "‖", completed: "✓", failed: "✗", cancelled: "⊘", skipped: "–" };
/** Steps whose details are open survive the refreshes. */
const open = new Set();
/** Inputs, forms and logs kept across refreshes, so that typing is never lost; cleared on navigation. */
let kept = new Map();
let source;
let notice;

function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") node.className = value;
    // Through the CSSOM: the page's CSP refuses style attributes.
    else if (key === "style") Object.assign(node.style, value);
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children.flat()) {
    if (child === undefined || child === null || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

/** The same element on every refresh. */
function keep(key, make) {
  if (!kept.has(key)) kept.set(key, make());
  return kept.get(key);
}

async function request(method, url, body) {
  const response = await fetch(url, {
    method,
    headers: { Accept: "application/json", ...(body !== undefined && { "Content-Type": "application/json" }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `${response.status} ${response.statusText}`);
  return data;
}
const get = (url) => request("GET", url);
const post = (url, body = {}) => request("POST", url, body);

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
const shortFile = (file) => (file && file.includes("/.aio/") ? file.slice(file.lastIndexOf("/.aio/") + 1) : file || "");
const runState = (run) => (run.pending ? "waiting" : run.status);
const pill = (status) => el("span", { class: `pill ${status}` }, status);
const runHref = (id) => `/runs/${encodeURIComponent(id)}`;
const workflowHref = (key) => `/workflows/${key.split("/").map(encodeURIComponent).join("/")}`;
const active = (status) => status === "running" || status === "queued";

/** The engine UI may be addressed as loopback: use the host this page came from. */
function engineLink(url) {
  try {
    const target = new URL(url);
    if (["127.0.0.1", "localhost", "0.0.0.0"].includes(target.hostname)) target.hostname = location.hostname;
    return target.href;
  } catch {
    return url;
  }
}

// ---- Actions -----------------------------------------------------------------------------------

/** Runs an action with its button disabled, then shows what happened. */
async function act(button, busy, action) {
  const label = button.textContent;
  button.disabled = true;
  button.textContent = busy;
  try {
    const done = await action();
    notice = done ? { text: done } : undefined;
  } catch (error) {
    notice = { text: error.message, error: true };
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
  refresh();
}

function startForm(key) {
  return keep(`start:${key}`, () => {
    const input = el("textarea", { class: "json", rows: 3, spellcheck: "false", "aria-label": `Input of ${key} (JSON)` }, "{}");
    const button = el("button", { class: "primary", type: "submit" }, "Start");
    const form = el("form", {
      class: "start",
      onsubmit: (event) => {
        event.preventDefault();
        act(button, "Starting…", async () => {
          let data;
          try {
            data = JSON.parse(input.value || "{}");
          } catch (error) {
            throw new Error(`The input is not valid JSON: ${error.message}`);
          }
          const { runId } = await post("/api/runs", { workflow: key, input: data });
          navigate(runHref(runId));
        });
      },
    }, el("label", {}, "Input (JSON)"), input, el("div", { class: "row" }, button));
    return form;
  });
}

function replyBox(run, request) {
  const id = `${run.id}:${request.stepId}`;
  const send = (button, reply, done) =>
    act(button, "Sending…", async () => {
      const sent = await post(`/api/runs/${encodeURIComponent(run.id)}/reply`, { ...reply, stepId: request.stepId });
      return sent.received ? done : `${done} The run has not resumed yet.`;
    });
  const controls = request.kind === "approval"
    ? keep(`approval:${id}`, () => {
        const comment = el("input", { type: "text", placeholder: "Comment (optional)", "aria-label": "Comment" });
        const approve = el("button", { class: "primary", type: "button", onclick: () => send(approve, { kind: "approval", decision: "approve", comment: comment.value }, `Approved ${request.stepId}.`) }, "Approve");
        const reject = el("button", { class: "danger", type: "button", onclick: () => send(reject, { kind: "approval", decision: "reject", comment: comment.value }, `Rejected ${request.stepId}.`) }, "Reject");
        return el("div", { class: "reply" }, comment, el("div", { class: "row" }, approve, reject));
      })
    : keep(`question:${id}`, () => {
        const answer = el("textarea", { rows: 3, placeholder: "Your answer", "aria-label": "Answer" });
        const button = el("button", { class: "primary", type: "submit" }, "Send");
        return el("form", {
          class: "reply",
          onsubmit: (event) => {
            event.preventDefault();
            if (answer.value.trim()) send(button, { kind: "question", answer: answer.value }, `Answered ${request.stepId}.`);
          },
        }, answer, el("div", { class: "row" }, button));
      });
  return el("div", { class: "box wait" },
    el("div", {}, el("b", {}, request.kind === "approval" ? "Approval" : "Question"), " · ", el("code", {}, request.stepId), request.ready ? null : el("span", { class: "muted" }, " · the run is not listening yet")),
    el("p", { class: "message" }, request.message),
    controls);
}

// ---- Graph -------------------------------------------------------------------------------------

function stepNode(node, run) {
  const key = `${node.id}@${node.line}`;
  const info = run
    ? [node.runs > 1 && `×${node.runs}`, node.attempts > 1 && `${node.attempts} attempts`, node.startedAt && duration(node.startedAt, node.endedAt)]
        .filter(Boolean).join(" · ")
    : "";
  return el("details", {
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
    el("ul", { class: "warnings" }, list.map((w) => el("li", {}, typeof w === "string" ? w : `${shortFile(file)}:${w.line}: ${w.message}`)))];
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

/** Each step as a bar between its start and its end, on the run's time scale. */
function timeline(view) {
  const steps = view.steps.filter((step) => step.startedAt);
  if (!steps.length) return null;
  const start = Math.min(...steps.map((step) => Date.parse(step.startedAt)));
  const end = Math.max(Date.now() * (view.run.endedAt ? 0 : 1), Date.parse(view.run.endedAt || "") || 0, ...steps.map((step) => Date.parse(step.endedAt || "") || Date.now()));
  const span = Math.max(1, end - start);
  return [el("h2", {}, "Timeline"),
    el("div", { class: "timeline" }, steps.map((step) => {
      const from = Date.parse(step.startedAt) - start;
      const to = (Date.parse(step.endedAt || "") || Date.now()) - start;
      const left = (from / span) * 100;
      const width = Math.max(0.6, ((to - from) / span) * 100);
      return el("div", { class: "lane", title: `${step.name || "(in progress)"} · ${step.status} · ${duration(step.startedAt, step.endedAt)}` },
        el("code", { class: "name" }, step.name || "(in progress)"),
        el("div", { class: "track" }, el("div", { class: `bar ${String(step.status).toLowerCase()}`, style: { left: `${left}%`, width: `${width}%` } })),
        el("span", { class: "dur" }, duration(step.startedAt, step.endedAt)));
    }))];
}

/** The agent output; it follows the end unless the reader scrolled up. */
function agentLog(runId, agent) {
  const pre = keep(`agent:${runId}`, () => el("pre", { class: "log" }));
  const text = agent && agent.lines.length ? agent.lines.join("\n") : "No agent output yet.";
  if (pre.textContent !== text) {
    const following = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 24;
    pre.textContent = text;
    if (following) requestAnimationFrame(() => (pre.scrollTop = pre.scrollHeight));
  }
  return [el("h2", {}, agent ? `Agent · ${agent.stepName}${agent.attempt > 1 ? ` (attempt ${agent.attempt})` : ""}` : "Agent"), pre];
}

// ---- Pages -------------------------------------------------------------------------------------

function runsTable(runs) {
  if (!runs.length) return el("p", { class: "muted" }, "No run yet.");
  return el("div", { class: "table-wrap" }, el("table", {},
    el("tr", {}, el("th", {}, "Status"), el("th", {}, "Workflow"), el("th", {}, "Started"), el("th", {}, "Duration")),
    runs.map((run) => el("tr", {},
      el("td", {}, pill(runState(run))),
      el("td", {}, el("a", { href: runHref(run.id) }, run.workflow)),
      el("td", {}, time(run.startedAt || run.queuedAt)),
      el("td", {}, duration(run.startedAt || run.queuedAt, run.endedAt))))));
}

function daemonBar(daemon) {
  if (daemon.state === "running") return null;
  const button = el("button", { class: "primary", type: "button", onclick: () => act(button, "Starting…", async () => (await post("/api/daemon/start"), "Daemon started.")) }, "Start the daemon");
  return el("div", { class: "box wait daemon" },
    el("span", {}, daemon.state === "stopped" ? "The daemon is stopped: workflows cannot run." : `The daemon is ${daemon.state}…`),
    daemon.state === "stopped" ? button : null);
}

function homePage({ daemon, projects, runs, error }) {
  const waiting = runs.filter((run) => run.pending && active(run.status));
  const going = runs.filter((run) => !run.pending && active(run.status));
  const recent = runs.filter((run) => !active(run.status)).slice(0, 15);
  const counts = [going.length + waiting.length && `${going.length + waiting.length} active`, waiting.length && `${waiting.length} waiting for you`].filter(Boolean).join(" · ");
  document.title = waiting.length ? `(${waiting.length}) aio` : "aio";
  const workflows = projects.flatMap((project) => project.workflows);
  const errors = projects.flatMap((project) => project.errors.map((e) => ({ ...e, project: project.name })));
  const files = projects.flatMap((project) => project.files.map((file) => ({ file, project: project.name })));
  return [
    daemonBar(daemon),
    error && el("div", { class: "box fail" }, el("pre", {}, error)),
    el("div", { class: "meta" }, el("span", {}, `daemon ${daemon.state}`), counts && el("span", {}, counts)),
    waiting.length ? [el("h2", {}, "Waiting for you"), runsTable(waiting)] : null,
    el("h2", {}, "In progress"),
    going.length ? runsTable(going) : el("p", { class: "muted" }, "Nothing running."),
    el("h2", {}, "Workflows"),
    workflows.length
      ? el("div", { class: "cards" }, workflows.map((w) => el("a", { class: "card", href: workflowHref(w.key) },
          el("code", {}, w.key), el("small", {}, shortFile(w.file)), w.warnings.length ? el("small", { class: "warn" }, `${w.warnings.length} graph warning(s)`) : null)))
      : files.length
        ? el("div", { class: "cards" }, files.map((f) => el("div", { class: "card" }, el("code", {}, f.project), el("small", {}, shortFile(f.file)))))
        : el("p", { class: "muted" }, "No workflow yet. In a project: aio init"),
    errors.length ? el("ul", { class: "warnings" }, errors.map((e) => el("li", {}, `${e.project}: ${shortFile(e.file)}: ${e.message}`))) : null,
    el("h2", {}, "Recent"),
    runsTable(recent),
  ];
}

function workflowPage({ key, graph, runs, file }) {
  document.title = `${key} · aio`;
  return [
    el("div", { class: "crumbs" }, el("a", { href: "/" }, "aio"), " / workflow"),
    el("h1", {}, key),
    el("div", { class: "meta" }, el("span", { class: "mono" }, `${shortFile(file)}:${graph.line || 1}`), el("span", {}, "read from the source, before any run")),
    el("h2", {}, "Start"),
    startForm(key),
    el("h2", {}, "Graph"),
    graph.nodes.length ? flow(graph.nodes, false, false) : el("p", { class: "muted" }, "No step found in the source."),
    warnings(graph.warnings, graph.file),
    el("h2", {}, "Recent runs"),
    runsTable(runs),
  ];
}

function runPage({ view, graph, ended, agent, engineUrl }) {
  const { run, pending, output } = view;
  const status = pending.length ? "waiting" : run.status;
  document.title = `${status} · ${run.workflow} · aio`;
  const result = run.status === "failed"
    ? [el("h2", {}, "Error"), el("div", { class: "box fail" }, el("pre", {}, (output && (output.message || (output.error && output.error.message))) || JSON.stringify(output, null, 2) || "unknown"))]
    : run.status === "completed" && output !== undefined
      ? [el("h2", {}, "Output"), el("div", { class: "box" }, el("pre", {}, typeof output === "string" ? output : JSON.stringify(output, null, 2)))]
      : [];
  const cancel = !ended && !pending.length
    ? keep(`cancel:${run.id}`, () => {
        const button = el("button", { class: "danger subtle", type: "button", onclick: () => {
          if (confirm("Cancel this run? A step already executing is not interrupted.")) {
            act(button, "Cancelling…", async () => ((await post(`/api/runs/${encodeURIComponent(run.id)}/cancel`)).outcome === "cancelled" ? "Run cancelled." : "Cancellation requested."));
          }
        } }, "Cancel run");
        return button;
      })
    : null;
  return [
    el("div", { class: "crumbs" }, el("a", { href: "/" }, "aio"), " / ", el("a", { href: workflowHref(run.workflow) }, run.workflow), " / run"),
    el("h1", {}, run.workflow),
    el("div", { class: "meta" },
      pill(status),
      el("span", { class: "mono" }, run.id),
      el("span", {}, `started ${time(run.startedAt || run.queuedAt)}`),
      el("span", {}, duration(run.startedAt || run.queuedAt, run.endedAt)),
      engineUrl && el("a", { href: engineLink(engineUrl), target: "_blank", rel: "noopener" }, "engine trace ↗"),
      cancel),
    pending.length ? [el("h2", {}, "Waiting for you"), pending.map((request) => replyBox(run, request))] : null,
    result,
    el("h2", {}, "Steps"),
    graph ? flow(graph.nodes, true, ended) : view.steps.length ? stepTable(view.steps) : el("p", { class: "muted" }, "No step yet."),
    graph && graph.others.length ? [el("h2", {}, "Steps outside the graph"), stepTable(graph.others)] : null,
    graph ? warnings(graph.warnings, graph.file) : null,
    timeline(view),
    agentLog(run.id, agent),
  ];
}

// ---- Routing and live updates ------------------------------------------------------------------

function route(path) {
  const run = /^\/runs\/([^/]+)$/.exec(path);
  if (run) return { api: `/api/runs/${run[1]}`, render: runPage, live: (data) => !data.ended };
  const workflow = /^\/workflows\/([^/]+)\/([^/]+)$/.exec(path);
  if (workflow) return { api: `/api/workflows/${workflow[1]}/${workflow[2]}`, render: workflowPage, live: () => true };
  return { api: "/api/overview", render: homePage, live: () => true };
}

let current;
let last;

function show(content) {
  // Typing goes on where it was.
  const focused = document.activeElement;
  const selection = focused && "selectionStart" in focused ? [focused.selectionStart, focused.selectionEnd] : undefined;
  const scroll = window.scrollY;
  const banner = notice && el("div", { class: `notice${notice.error ? " error" : ""}`, role: "status" },
    el("span", {}, notice.text), el("button", { type: "button", class: "subtle", "aria-label": "Dismiss", onclick: () => ((notice = undefined), refresh()) }, "×"));
  main.replaceChildren(...[banner, content].flat(4).filter(Boolean));
  window.scrollTo(0, scroll);
  if (focused && focused !== document.body && main.contains(focused)) {
    focused.focus({ preventScroll: true });
    if (selection) focused.setSelectionRange(...selection);
  }
}

function render(data) {
  last = data;
  try {
    show(current.render(data));
  } catch (error) {
    show(el("div", { class: "box fail" }, el("pre", {}, error.message)));
  }
  live.hidden = !current.live(data);
}

/** Draws again what was last received, with the notice and running clocks up to date. */
function refresh() {
  if (last) render(last);
}

function load() {
  if (source) source.close();
  current = route(location.pathname);
  last = undefined;
  kept = new Map();
  main.replaceChildren(el("p", { class: "muted" }, "Loading…"));
  // The first page comes from a plain request, the rest as it changes.
  get(current.api).then(render, (error) => show(el("div", { class: "box fail" }, el("pre", {}, error.message))));
  source = new EventSource(`/api/events?path=${encodeURIComponent(current.api)}`);
  source.onmessage = (event) => render(JSON.parse(event.data));
  source.addEventListener("failure", (event) => {
    const { error } = JSON.parse(event.data);
    show(el("div", { class: "box fail" }, el("pre", {}, error)));
  });
}

function navigate(href) {
  history.pushState(null, "", href);
  notice = undefined;
  load();
  window.scrollTo(0, 0);
}

document.addEventListener("click", (event) => {
  const link = event.target.closest && event.target.closest("a[href^='/']");
  if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || link.target) return;
  event.preventDefault();
  navigate(link.getAttribute("href"));
});
window.addEventListener("popstate", load);
// Running clocks move between updates.
setInterval(() => {
  if (last && current.live(last) && !main.contains(document.activeElement)) refresh();
}, 5000);

load();
