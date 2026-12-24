# aio v3 sources

TypeScript (`.mts`, ESM) for the v3 engine described in `docs/prd-v3.md` and
`specs/` domain 06. The v2 CommonJS runtime in `lib/` stays until 1.0.

- Only erasable TypeScript syntax (no enums, namespaces or parameter properties):
  tests run directly with Node type stripping, `npm run build` compiles to `dist/`.
- Relative imports use the `.mts` extension; the build rewrites them to `.mjs`.
- Tests live next to the code as `*.test.mts` and use `node:test`.

Layout:

- `engine/` — engine services supervised by the daemon (Redis, Inngest).
- `harness/` — agent harness contract and implementations.
- `daemon/` — daemon process, PID file, start/stop/status and user service.
- `projects/` — registry of projects containing `.aio/`.
- `worker/` — loads workflow files and replaces the worker when they change.
- `workflow/` — `aio.workflow()`, run limits and the interrupted step notice.
- `app/` — application core: every use case, behind driven ports (spec 08.00.00).
- `aio.mts` — composition root of the core: wires its ports to the daemon, engine, registry and logs.
- `tui/` — terminal UI opened by `aio`; like `web/`, imports only `app/`, `ui/` and engine types.
- `web/` — web view served by `aio web` (spec 08.03), a process of its own over `app/`; `assets/` is the page.
- `mcp/` — MCP server served by `aio mcp` (spec 08.04) on stdio, over `app/`.
- `graph/` — workflow graphs read from the source, and runs laid over them (spec 06.08).
- `cli/` — entry of the interfaces (dispatched from `lib/cli.js` to `dist/`) and scripting commands.
- `ui/` — plain text helpers shared by the interfaces (runs, logs, graphs).
- `client/` — client of the engine run by the daemon.
- `notify/` — notifications of the v2 `config.yaml`, sent by an internal engine function.
- `index.mts` — public types of workflow files.
- `paths.mts` — XDG configuration and data directories.
