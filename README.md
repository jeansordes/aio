# @jeansordes/aio

Run AI agent workflows in the background, and follow them from your terminal or your
browser.

Workflows are TypeScript files in `.aio/workflows/`. A local daemon runs them; closing
an interface never stops a run.

```bash
npm install -g @jeansordes/aio
cd your-project
aio init && aio daemon start
aio
```

## Two interfaces, one core

**`aio`** opens the terminal interface:

```
aio   ● daemon running   2 active · 1 waiting for you

In progress
▸ ⏸ blog/implement-issue         waiting for you (1)      4m12s
  ● perso/goal                   running                 12m03s

Workflows
  ▷ blog/implement-issue
  ▷ perso/goal

Recent
  ✓ blog/goal                    completed                3m10s  12-22 18:02

↑↓ move · ⏎ open · w web · q quit
```

Enter on a run shows its steps, the agent at work and its pending requests: `a`
approves, `r` rejects, `t` answers, `c` cancels, PgUp/PgDn scroll the logs, Esc goes
back. Enter on a workflow asks for its JSON input and starts it. `s` starts the daemon
when it is stopped.

**`aio web`** shows the same in a browser, live, with more room: each run over its
workflow graph, a timeline of its steps, the agent output, and buttons to start a
workflow, approve, reject, answer or cancel. It is a process of its own at
<http://127.0.0.1:8290> (`AIO_PORT_WEB`): `aio web` keeps it in the foreground until
Ctrl-C, and `w` in the terminal interface starts it in the background (it stops after
30 minutes without an open page). Through Tailscale (`AIO_HOST` set to the tailnet
address) it works on a phone.

**`aio mcp`** lets an agent (Claude Code, Codex, Claude Desktop) see and drive aio from a
conversation: list workflows and runs, start or cancel one, read its logs and graph, and
follow it live (`aio_wait` returns as soon as the run changes). Register it once:

```bash
claude mcp add aio -- aio mcp                 # Claude Code
```

```toml
# ~/.codex/config.toml (Codex)
[mcp_servers.aio]
command = "aio"
args = ["mcp"]
```

Approvals and questions stay yours: the agent tells you what is asked and how to reply.
`aio mcp --allow-reply` adds `aio_reply`, so that an agent may reply in your name when
you ask it to.

All three are adapters over one application core (`src/app/`): the daemon and the core run
without any interface, and scripts use the same core through a few commands
(`aio ls`, `status`, `logs`, `reply`, `cancel`).

## Notifications

Notification targets live in `$XDG_CONFIG_HOME/aio/config.yaml` (default
`~/.config/aio/config.yaml`):

```yaml
notifications:
  events: [paused, completed]
  timeoutMs: 3000
  webUrl: http://my-box.tail1234.ts.net:8290   # optional: link to the run in aio web
  remind: 4h                                    # optional: notify again while a request waits
  targets:
    - name: phone
      type: ntfy
      url: ${AIO_NTFY_URL}
    - name: discord
      type: discord
      url: ${AIO_DISCORD_WEBHOOK}
    - name: pushover
      type: pushover
      token: ${AIO_PUSHOVER_TOKEN}
      user: ${AIO_PUSHOVER_USER}
    - name: generic
      type: webhook
      url: ${AIO_WEBHOOK_URL}
      headers:
        Authorization: "Bearer ${AIO_WEBHOOK_TOKEN}"
```

They receive `started`, `completed`, `failed` and `approval_required` events (and
`cancelled` if listed); `paused` means `approval_required` and `failed`. Delivery is
bounded and never stops a run. Restart the daemon after editing the file.

With `webUrl` (the web view's address as your phone sees it, `${ENV}` allowed), each
notification links to its run: an `Open:` line, a `url` field for webhooks, and on ntfy
and Pushover a tap opens the run, where you can approve or answer. `aio web` must be
running there, with `AIO_HOST` set to the tailnet address.

With `remind`, an approval or a question nobody answered is notified again every
interval (at least `5m`, at most 20 times) until it is answered or times out; the
message says it is a reminder and webhooks get a `reminder` number. A workflow can
choose per request with `approve(id, { message, remind: "1h" })`, or `remind: false`.
The interval is fixed when the request is made: editing the file applies to the next
ones.

### Requirements

- Node.js 22.6 or later.
- `redis-server` installed (aio starts its own instance; Inngest comes with the package).
- Recommended on Linux: `bwrap` (bubblewrap), so the engine is not reachable from the network.
- At least one signed-in CLI: `claude` (Claude Code) and/or `codex`. aio uses their
  subscription sign-in and never reads their tokens. Cursor and custom harnesses
  are not supported.

## Quick start

```bash
cd your-project
aio init                 # .aio/workflows/goal.ts and editor types
aio daemon start
aio run goal '{"objective":"Add a --json flag to the ls command","criteria":["ls --json prints valid JSON","Tests pass"],"testCommand":["npm","test"]}'
aio                      # follow it in the terminal interface
```

Model profiles are required for agent steps (see [profiles](#profiles-and-fallback)).
`aio init --example goal|implement|scripts|approval` picks another starting point; it
never overwrites a file unless `--force` is given. The sources are in
[examples/v3](examples/v3).

`init` links `.aio/node_modules/@jeansordes/aio` to the installed aio so editors
resolve the types (ignored by `.aio/.gitignore`). If that installation moves, for
instance after a Node upgrade or an npx cache cleanup, run `aio init` again. After
cloning a project on another machine, run it there too.

## Daemon

```bash
aio daemon start | stop | status
aio daemon run       # in the foreground
aio daemon install   # systemd user unit (Linux) or launchd agent (macOS)
```

The daemon runs Redis, Inngest and one worker that loads `.aio/workflows/*.ts` of
every registered project, and reloads when a file changes. `aio init`, or any v3
command inside a directory containing `.aio/`, registers the project (`aio project
ls`, `aio project rm <path|name>`). Closing the terminal does not stop a run, and a
run resumes after a restart without repeating completed steps.

State lives in `$XDG_DATA_HOME/aio` (`~/.local/share/aio`, or `AIO_DATA_DIR`); daemon
and engine logs are in its `logs/` directory. Ports default to 8288 (UI and API),
8289, 50052, 50053 and 6391 (Redis); override them with `AIO_PORT_INNGEST`,
`AIO_PORT_CONNECT_GATEWAY`, `AIO_PORT_CONNECT_GATEWAY_GRPC`,
`AIO_PORT_CONNECT_EXECUTOR_GRPC` and `AIO_PORT_REDIS`.

### Network exposure

Inngest always listens on every interface for its gateway and gRPC ports. On Linux,
when [bubblewrap](https://github.com/containers/bubblewrap) (`bwrap`) can create an
unprivileged network namespace, aio runs Redis and Inngest inside one: only the UI/API
and the worker gateway are reachable, on `127.0.0.1` (or `AIO_HOST`), relayed through
Unix sockets in a private directory. `AIO_ENGINE_ISOLATION` selects `auto` (default:
isolate when possible), `required` (refuse to start otherwise) or `off`. Without
isolation (macOS, no bwrap), `aio daemon status` says so and lists the exposed ports:
block them with a firewall. Debian/Ubuntu: `sudo apt install bubblewrap`.

## Writing a workflow

A file in `.aio/workflows/` default-exports a function that receives the aio context
and returns `aio.workflow(id, options, handler)`. Only `import type` from the package.
This is a short Goal; the shipped [goal.ts](examples/v3/goal.ts) also feeds back test
output, asks you about unverifiable criteria and asks before going past its rounds.

```ts
import type { WorkflowModule } from "@jeansordes/aio";

type Input = { objective: string; criteria: string[] };

const goal: WorkflowModule = (aio) =>
  aio.workflow<Input>("short-goal", { description: "Work until verified" }, async ({ input, agent, script, validate }) => {
    let feedback = "";
    for (let round = 1; round <= 5; round++) {
      await agent(`action-${round}`, "mid", `${input.objective}\n${feedback}`);
      const tests = await script(`test-${round}`, "npm", ["test"]);
      const review = await validate(`validate-${round}`, {
        criteria: input.criteria,
        context: { ok: tests.ok, stdout: tests.stdout, stderr: tests.stderr },
      });
      if (review.allSatisfied && tests.ok) return { rounds: round, criteria: review.criteria };
      feedback = `Correct this:\n${JSON.stringify(review.criteria)}\n${tests.stderr}`;
    }
    return { rounds: 5, unfinished: feedback };
  });

export default goal;
```

`options` accepts `description`, `input` (a function returning the typed input or
throwing, or a Zod-like schema, checked before the run starts), `maxInvocations`
(agent and script invocations per run, retries included; default 100) and `timeout`
(such as `"2h"`). Each step ID must be stable: completed steps are not run again.
Code outside steps runs again on every resume, so keep effects inside helpers or
`run`. A plain error thrown by the handler is retried by the engine; give it
`name: "FatalError"` to fail the run at once (`"NonRetriableError"` still works).

## Helpers

The handler receives `input`, `runId`, `attempt`, `logger` and the helpers below.
None of them exposes the engine: workflows keep working if aio changes engine.

| Helper | What it does |
|---|---|
| `run(id, action)` | Runs `action` once as a durable step and returns its stored (JSON) result on every replay. Not counted against `maxInvocations`. |
| `sleep(id, duration)`, `sleepUntil(id, time)` | Suspends the run, without a process waiting, for a duration such as `"10m"` or until a time. |
| `agent(id, profile, prompt, options?)` | An agent session of a profile (default `mid`). Options: `permissionMode` (`"edit"` or `"read-only"`), `outputSchema`, `cwd`, `maxWaits`. Returns `text`, `output` and a summary. |
| `validate(id, { criteria, profile?, prompt?, context? })` | A separate read-only agent (default `low`) returns `satisfied`, `not_satisfied` or `indeterminate` with evidence for each criterion, plus `allSatisfied` and `indeterminate`. It cannot run commands: pass their results in `context`. |
| `script(id, command, args?, options?)` | A command without a shell, from the project root, 10 minutes by default. A failure is a result (`ok`, `exitCode`, `stdout`, `stderr`), not an error. |
| `approve(id, { message, timeout?, remind? })` | Waits for `aio reply approve` or `reject`. Returns `decision`: `approve`, `reject` or `timeout` (default 7 days). `remind: "4h"` notifies again while nobody replied (default `notifications.remind`, `false` for none). |
| `ask(id, { question, timeout?, remind? })` | Waits for `aio reply answer`. Returns `answer`, or `timedOut`. |
| `agentStep(id, harness, options)`, `invoke(id, action)` | Lower level: a given harness (`aio.claude()`, `aio.codex()`), or any counted step. |

An agent step that runs again after a failure or restart is told to inspect the
project first, because the earlier attempt may have changed files.

## Profiles and fallback

aio reads `~/.config/aio/model-profiles.yaml` (there is no built-in
profile). Helpers use `mid` for actions and `low` for validation by default:

```yaml
profiles:
  low:
    - { harness: claude, model: haiku }
  mid:
    - { harness: claude, model: sonnet }
    - { harness: codex, model: your-codex-model-id }
  high:
    - { harness: claude, model: opus }
```

Entries are tried in order. A missing CLI is skipped; an exhausted quota, a rate
limit or an unavailable model moves to the next entry; any other failure, including
a missing sign-in, stops the step. When every entry is limited and the reset time is
known, the run sleeps until then (up to `maxWaits`, default 3) without a process
waiting; otherwise it stops with the reason. `aio.registerHarness(id, harness)` adds
a harness usable in the profiles of a project. The worker reads this file when it
starts using profiles: restart the daemon after editing it.

## Approvals

The terminal interface shows pending approvals and questions first; open the run and
press `a`, `r` or `t`. From a script:

```bash
aio reply <run> approve [-m <comment>] [--step <step>]
aio reply <run> reject [-m <comment>] [--step <step>]
aio reply <run> answer "text" [--step <step>]
```

`--step` is needed only when several requests are pending. [Notifications](#notifications)
name the run and the reply commands, link to the run in `aio web` with `webUrl`, and
come back with `remind` while nobody replied.

## Commands

| Command | Purpose |
|---|---|
| `aio` | Terminal interface. |
| `aio web [run]` | Web view. |
| `aio mcp [--allow-reply]` | MCP server on stdio, for agents. |
| `aio run <workflow> [json]` or `--input <file\|->` | Start a run and print its ID. `<project>/<id>` targets another project. |
| `aio init [--example <name>] [--force]` | Create `.aio/` with an example. |
| `aio daemon start\|stop\|status\|run\|install` | Manage the daemon. |
| `aio update` | Update a global install. |

For scripts:

| Command | Purpose |
|---|---|
| `aio ls [--limit <n>]` | Projects, workflows, recent runs. |
| `aio status [run]` | Steps over the workflow graph, pending requests, result. |
| `aio logs <run> [step] [-f]` | Agent logs. |
| `aio reply <run> approve\|reject\|answer ...` | Reply to a pending request. |
| `aio cancel <run>` | Cancel; a step already executing is not interrupted. |
| `aio graph [workflow]` | Steps, conditions and loops of a workflow, read from its source. |
| `aio project ls\|rm <path\|name>` | Registered projects. |

## Logs and UI

Each agent session writes its events and full prompt to
`<data directory>/runs/<runId>/<stepId>.<attempt>.jsonl`, readable by you only and
kept 14 days (`AIO_LOG_RETENTION_DAYS`).

Every workflow has a graph read from its source, without running it: steps (the
`run`, `agent`, `script`, `validate`, `approve`, `ask`, `sleep`… calls), `if`/`switch`
branches, loops and `Promise.all` groups. IDs such as `` `review-${n}` `` become
`review-*`; functions of the same file are followed. `aio graph` prints it, and
`aio status`, the terminal interface and the web view show each run over the graph it started with:
iterations, the branch taken, what was skipped. A step ID without fixed text, or the
context passed to a function of another file, is reported as a warning (also in
`aio daemon status`).

The Inngest web UI at <http://127.0.0.1:8288>
shows engine traces and step outputs and lets you replay or cancel runs.

## Security

- The UI, the web view and the API have **no authentication** and listen on 127.0.0.1.
  `AIO_HOST` can set a tailnet address; never expose them publicly. The web view
  takes actions only from its own page (JSON requests from the same origin) and answers
  only IP addresses, localhost, the machine name, `*.ts.net`
  names and those listed in `AIO_WEB_HOSTS`.
- `inngest start` binds the connect gateway (8289) and two gRPC ports (50052, 50053)
  on **all interfaces**, with no option to change it. Block these ports with a
  firewall on machines reachable from untrusted networks.
- Workflow files are code executed by the daemon with your permissions. Only register
  projects you trust.
- Agents in `edit` mode can change files, and Claude Code's shell commands are not
  sandboxed. Claude `read-only` sessions get only Read, Glob and Grep, and therefore
  do not load `CLAUDE.md`. Codex runs with approvals disabled, without your Codex
  rules, MCP servers, apps or plugins.
- Redis is bound to 127.0.0.1 with a generated password.

## Known limitations

- v2 YAML workflows and sessions are gone (0.12); there is no conversion. Cursor and
  custom CLI harnesses from `config.yaml` are not supported.
- The gateway ports above cannot be restricted by aio.
- Cancelling does not stop the step that is already executing.
- Evidence from `validate` is the validator's report; use scripts for deterministic
  checks.
- A retried agent step may find partial changes left by the previous attempt.

## Commands and development

`aio --help` shows usage; `aio --version` shows installation details.
`aio update` updates supported global installations. Set
`AIO_NO_UPDATE_CHECK=1` to disable startup update checks.

From this repository:

```bash
npm ci
npm test
./dev-bin/daio
```
