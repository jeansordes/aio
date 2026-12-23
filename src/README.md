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
- `paths.mts` — XDG configuration and data directories.
