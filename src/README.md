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
- `cli/` — v3 commands, dispatched from `lib/cli.js` to `dist/`.
- `client/` — client of the local engine API: runs, traces, pending requests, text formatting.
- `notify/` — notifications of the v2 `config.yaml`, sent by an internal engine function.
- `index.mts` — public types of workflow files.
- `paths.mts` — XDG configuration and data directories.
