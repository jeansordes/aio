# @jeansordes/aio

A keyboard-driven terminal for agent workflows, independent validation and scripts.

## Start

Install and authenticate a Cursor Agent CLI or Codex CLI, then run in your project:

```bash
npx @jeansordes/aio
# or: bunx @jeansordes/aio
# or: npm install -g @jeansordes/aio && aio
```

The menu puts **Workflow** and **Goal** first, followed by Resume (when available),
Settings, Version, Help, Update and Quit. Use arrows and Enter, or Esc to return.
A script-only workflow does not require an agent CLI or model profile.

**Goal** asks for an objective and success criteria. Add, edit or delete criteria,
then choose **Finish criteria**. At least one criterion is required. Text entry
accepts literal `q`; quitting is a menu or execution command only. Goal builds an
action → validation → end workflow, with a correction loop back to the action.
The validator runs independently and must provide evidence for every criterion.

The first agent setup offers `low`, `mid` and `high` model profiles. Enter actual
model identifiers accepted by your chosen CLI; aio does not infer identifiers from
family names such as Luna/Sol/Astra or Haiku/Sonnet/Opus. Actions default to `mid`,
routing to `low`. Settings supports profile creation, renaming, deletion, editing
and reordering. Before **Launch**, inspect the node list and optionally change each
agent node's profile for this session.

During execution:

- Arrows inspect numbered nodes independently of the currently running node.
- The animated marker identifies execution; `>[n]<` identifies inspection.
- `f` returns inspection to the active node; PgUp/PgDn scroll its details and output.
- `p` pauses after the current invocation. Pauses offer guidance and resume.
- `q`, Ctrl+C or terminal closure stop the running process and its tools.

Execution runs only while aio is open. One session can execute per project.
The view adapts to terminal size; full events and output remain in session logs.

## Version 2 workflows

Put YAML files in `.aio/workflows/`. The package includes
[an implementation and validation workflow](examples/review.yaml) and
[a script action and routing workflow](examples/scripts.yaml).

```yaml
version: 2
name: implement-and-check
initial: implement
maxInvocations: 100
nodes:
  implement:
    type: action
    prompt: Implement TASK.md and address any prior validation findings.
    modelProfile: mid
    next: validate
  validate:
    type: route
    prompt: Independently inspect the implementation and relevant test results.
    modelProfile: low
    criteria:
      - The behavior described in TASK.md is implemented and relevant tests pass.
    routes:
      - to: implement
        description: Corrections are needed.
      - to: complete
        description: Every criterion is satisfied with evidence.
  complete:
    type: end
```

Each node may have a display `name`. Node order determines display numbers;
references in YAML continue to use stable node IDs.

An **action** has a `prompt`, `modelProfile` and `next`. It performs one invocation,
then reports `done` with a summary, or `blocked` with a summary and user request.
It does not assess its own success criteria. Prior routing findings are included
in subsequent action prompts.

A **route** has a `prompt`, `modelProfile`, and authorized `routes` with `to` and
`description`. It reports a destination and justification, or asks the user for
help. Optional `criteria` require one `{status, evidence}` entry per criterion:
`satisfied`, `not_satisfied`, or `indeterminate`. Only all-satisfied results may
route directly to an end. Indeterminate results require a blocked report with a
user request. The prompt prohibits editing project work; this is an instruction
boundary, not a universal read-only OS sandbox.

An **end** completes execution without launching a process.

A **script** declares `command`, `args` and exactly one of `next` or `routes`.
It runs from the project directory, with the environment inherited from aio and
no implicit shell. Use `node`, `python3`, or another interpreter explicitly.

```yaml
type: script
command: node
args: [scripts/check.js]
timeoutMs: 600000
routes:
  - to: implement
    description: Corrections are required.
  - to: complete
    description: The checks pass.
```

For a fixed `next`, exit code 0 advances and stdout/stderr are logs. A routing script
must exit 0 and print a single JSON object such as
`{"to":"complete","summary":"All checks passed"}` to stdout; put diagnostic logs
on stderr. Unexpected exits, invalid destinations, invalid/oversized JSON (64 KiB)
and timeouts pause for the user. Scripts never trigger model fallback. The timeout
defaults to ten minutes and is configurable with `timeoutMs`.

Every launched agent or script counts against `maxInvocations` (default 100),
including failed fallback attempts. At the limit aio pauses. Explicit resume
starts a fresh execution window. Cycles must have an eventual path to an end.

## Global CLI configuration and model profiles

Harness definitions and notifications live in `$XDG_CONFIG_HOME/aio/config.yaml`,
or `~/.config/aio/config.yaml` when the variable is unset or relative. Cursor and
Codex are built in; their CLIs own authentication. Custom harnesses are supported:

```yaml
harnesses:
  custom:
    command: /absolute/path/to/your-cli
    args: ["--print", "{{model_args}}", "{{prompt}}"]
    modelArgs: ["--model", "{{model}}"]
```

Custom CLIs must run headlessly and write the requested report file. Use their
actual arguments. For stdin prompts, set `promptInput: stdin` and add the CLI's
required stdin flag to `args`. Templates are `{{prompt}}`, `{{project_root}}`,
`{{model}}` and the standalone `{{model_args}}` expansion. Optional
`successExitCodes` defaults to `[0]`. Relative executable paths resolve from the
global configuration directory.

`model-profiles.yaml` lives in that same global directory. Each name maps directly
to an ordered list of explicit harness/model pairs. These identifiers are examples
to replace with ones accepted by your CLIs:

```yaml
profiles:
  low:
    - harness: codex
      model: your-lightweight-model-id
  mid:
    - harness: codex
      model: your-primary-model-id
    - harness: cursor
      model: your-fallback-model-id
  high:
    - harness: codex
      model: your-advanced-model-id
```

The first entry has priority. Missing executables are skipped. Recognized
model-unavailable, exhausted-quota or rate-limit failures try the next entry;
unknown errors or invalid agent reports pause. Failure classification uses process
failure diagnostics, not model prose claiming a quota problem. A CLI that hides
its failure reason may require manual intervention. No universal quota lookup or
automatic model discovery is assumed.

Unavailable pairs are excluded for the current execution window and reconsidered
on explicit resume. A fallback stops the old process group, retains partial edits,
and instructs the next agent to inspect the actual project before continuing.
Selection and fallback events record profile, entry number, harness, requested
model and reason. Requested models are never presented as confirmed actual models.
When every entry is unavailable, aio pauses.

Workflow nodes use `modelProfile` only. Settings renames do not rewrite project
workflows; update their references separately. Session profile changes made before
launch do not edit the source YAML.

## Notifications

Configure optional notifications once in the same global config file; they
apply to sessions in every project. The default events are `paused` and
`completed`. You can also request `started` and `resumed`.

```yaml
notifications:
  events: [paused, completed]
  timeoutMs: 3000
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

Remove destinations you do not use and provide the referenced environment
variables when starting aio. ntfy expects a topic URL; Pushover needs an
application token and a user key. The generic webhook receives JSON containing
`event`, `timestamp`, `machine`, `project`, `workflow`, `node`,
`title` and `message`. The message can include the pause reason or a short
result; full prompts and transcripts are not sent.

Delivery errors are displayed and recorded without stopping the workflow.
Requests have bounded timeouts and are not retried automatically. Acceptance
by the service does not establish that a notification reached your device.

## Persistence and compatibility

`.aio/sessions/current/session.json` contains the version 2 workflow, referenced
profiles, concrete CLI definitions, position, guidance and result history.
`events.jsonl` and `conversation.log` preserve full execution logs. Session data
is ignored by Git. Resume uses its snapshot even if workflow or profile files change.

Accepted results and transitions are saved atomically. Interrupted attempts may
have changed files even though no result was accepted. Starting a new session
archives the previous directory under `.aio/sessions/archive-*`; it does not delete
its results or logs. A stale lock after a forced kill requires checking that the old
aio and agent processes stopped before removing `.aio/sessions/lock`.

This is a breaking format change. Legacy goal nodes, old sessions, `defaultHarness`,
`defaultModel` and per-node concrete harness/model overrides are unsupported. Create
new version 2 definitions and configure profiles; remove obsolete global defaults
from `config.yaml`. Old sessions are reported in the menu and archived on the next
launch. No automatic conversion or legacy execution engine is provided.

Criterion evidence is reported by the independent routing agent. Aio validates its
report structure and completion gate; it does not independently prove qualitative
claims. For deterministic checks, use scripts.

## Version 3 (preview)

v3 describes workflows in TypeScript and runs them in the background on a local
[Inngest](https://www.inngest.com/) server. It is a preview next to v2: the menu,
YAML workflows and sessions described above keep working until 1.0. YAML files are
not converted.

### Requirements

- Node.js 22.6 or later.
- `redis-server` installed (aio starts its own instance; Inngest comes with the package).
- At least one signed-in CLI: `claude` (Claude Code) and/or `codex`. aio uses their
  subscription sign-in and never reads their tokens. Cursor and custom v2 harnesses
  are not supported by v3.

### Quick start

```bash
cd your-project
aio init                 # .aio/workflows/goal.ts and editor types
aio daemon start
aio run goal '{"objective":"Add a --json flag to the ls command","criteria":["ls --json prints valid JSON","Tests pass"],"testCommand":["npm","test"]}'
aio status               # or: aio watch
```

Model profiles are required for agent steps (see [profiles](#profiles-and-fallback)).
`aio init --example goal|implement|scripts|approval` picks another starting point; it
never overwrites a file unless `--force` is given. The sources are in
[examples/v3](examples/v3).

`init` links `.aio/node_modules/@jeansordes/aio` to the installed aio so editors
resolve the types (ignored by `.aio/.gitignore`). If that installation moves, for
instance after a Node upgrade or an npx cache cleanup, run `aio init` again. After
cloning a project on another machine, run it there too.

### Daemon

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

### Writing a workflow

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

### Helpers

The handler receives `input`, `runId`, `attempt`, `logger` and the helpers below.
None of them exposes the engine: workflows keep working if aio changes engine.

| Helper | What it does |
|---|---|
| `run(id, action)` | Runs `action` once as a durable step and returns its stored (JSON) result on every replay. Not counted against `maxInvocations`. |
| `sleep(id, duration)`, `sleepUntil(id, time)` | Suspends the run, without a process waiting, for a duration such as `"10m"` or until a time. |
| `agent(id, profile, prompt, options?)` | An agent session of a profile (default `mid`). Options: `permissionMode` (`"edit"` or `"read-only"`), `outputSchema`, `cwd`, `maxWaits`. Returns `text`, `output` and a summary. |
| `validate(id, { criteria, profile?, prompt?, context? })` | A separate read-only agent (default `low`) returns `satisfied`, `not_satisfied` or `indeterminate` with evidence for each criterion, plus `allSatisfied` and `indeterminate`. It cannot run commands: pass their results in `context`. |
| `script(id, command, args?, options?)` | A command without a shell, from the project root, 10 minutes by default. A failure is a result (`ok`, `exitCode`, `stdout`, `stderr`), not an error. |
| `approve(id, { message, timeout? })` | Waits for `aio approve` or `aio reject`. Returns `decision`: `approve`, `reject` or `timeout` (default 7 days). |
| `ask(id, { question, timeout? })` | Waits for `aio answer`. Returns `answer`, or `timedOut`. |
| `agentStep(id, harness, options)`, `invoke(id, action)` | Lower level: a given harness (`aio.claude()`, `aio.codex()`), or any counted step. |

An agent step that runs again after a failure or restart is told to inspect the
project first, because the earlier attempt may have changed files.

### Profiles and fallback

v3 reads the same `~/.config/aio/model-profiles.yaml` as v2 (there is no built-in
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

### Approvals

`aio status` lists pending approvals and questions.

```bash
aio approve <run> [step] [-m <comment>]
aio reject <run> [step] [-m <comment>]
aio answer <run> [step] "text"
```

The notification targets of the v2 [`config.yaml`](#notifications) also receive v3
`started`, `completed`, `failed` and `approval_required` events (and `cancelled` if
listed). `paused` means `approval_required` and `failed`. Messages name the run and
the reply commands. Restart the daemon after editing the file.

### Commands

| Command | Purpose |
|---|---|
| `aio init [--example <name>] [--force]` | Create `.aio/` with an example. |
| `aio run <workflow> [json]` or `--input <file\|->` | Start a run and print its ID. `<project>/<id>` targets another project. |
| `aio ls [--limit <n>]` | Projects, workflows, recent runs. |
| `aio status [run]` | Steps over the workflow graph, pending requests, result. |
| `aio watch [run]` | Follow live; `q` leaves the run running. |
| `aio logs <run> [step] [-f]` | Agent logs. |
| `aio cancel <run>` | Cancel; a step already executing is not interrupted. |
| `aio open [run]` | Open the web view on a run or the run list. |
| `aio graph [workflow]` | Steps, conditions and loops of a workflow, read from its source. |

### Logs and UI

Each agent session writes its events and full prompt to
`<data directory>/runs/<runId>/<stepId>.<attempt>.jsonl`, readable by you only and
kept 14 days (`AIO_LOG_RETENTION_DAYS`).

Every workflow has a graph read from its source, without running it: steps (the
`run`, `agent`, `script`, `validate`, `approve`, `ask`, `sleep`… calls), `if`/`switch`
branches, loops and `Promise.all` groups. IDs such as `` `review-${n}` `` become
`review-*`; functions of the same file are followed. `aio graph` prints it, and
`aio status`, `aio watch` and the web view show each run over the graph it started with:
iterations, the branch taken, what was skipped. A step ID without fixed text, or the
context passed to a function of another file, is reported as a warning (also in
`aio daemon status`).

The aio web view at <http://127.0.0.1:8290> (`AIO_PORT_WEB`) lists workflows and runs
and follows a run live over its graph. The Inngest web UI at <http://127.0.0.1:8288>
shows engine traces and step outputs and lets you replay or cancel runs.

### Security

- The UI, the web view and the API have **no authentication** and listen on 127.0.0.1.
  `AIO_HOST` can set a tailnet address; never expose them publicly. The web view is
  read-only and answers only IP addresses, localhost, the machine name, `*.ts.net`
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

### Known limitations

- Preview: no conversion of v2 YAML workflows or sessions, no interactive menu, no
  Cursor or custom CLI harness from `config.yaml`.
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
