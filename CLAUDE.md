# opencode-teleport Contributor & Agent Guide

`@sibylline-labs/opencode-teleport` is an MIT-licensed OpenCode V2 plugin and standalone CLI for lossless bidirectional teleportation of live OpenCode sessions and dirty git workspaces between local machines and remote `opencode serve` instances.

## Verification Commands

Run all four checks before committing or opening a pull request:

```bash
bun run typecheck
bun run lint
bun run lint:pragma
bun test
```

Run the isolated clean-room `npm pack` tarball + verbatim README CLI verification suite explicitly:

```bash
bun run test:clean-room
```

Run the live two-server `opencode serve` end-to-end suite explicitly (requires `opencode` on `PATH`):

```bash
bun run test:e2e
```

Run the same round trip over real Rex servers on throwaway home directories (requires `rex` and `opencode` on `PATH`):

```bash
bun run test:e2e:rex
```

## Architecture & Plane Rules

See [`docs/dev/LAYOUT.md`](docs/dev/LAYOUT.md) and [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for the full directory tree and invariants.

1. **Strict top-level plane separation under `src/`**:
   - `src/index.ts` is the sole top-level file in `src/` (package root barrel exporting the OpenCode V2 server plugin default export plus core types).
   - `src/core/`: 100% pure, runtime-agnostic types, `teleport-bundle@1` validation, secret scanning, POSIX ustar+gzip archive codec, lease state machine, and error catalog. Must never import from other planes or `node:child_process`.
   - `src/git/`: argv-only git subprocess execution, workspace capture/materialization, and atomic `.git/teleport-leases.json` persistence. Never uses shell interpolation.
   - `src/opencode/`: OpenCode V2 HTTP/CLI client with host-bound Basic auth, quiesce (`interrupt?resume=false` + `wait`), export, and safe replace-import with rollback.
   - `src/transport/`: pluggable `TeleportTransport` adapters (`byo-local`, `byo-rpc`, `byo-rex`, `byo-ssh`).
   - `src/bus/`: optional `eris bus` handoff around a cloud push and pull; never fails a teleport.
   - `src/engine/`: transactional push, pull, and status orchestrators.
   - `src/plugin/`: OpenCode V2 server plugin (`/teleport` slash command, prompt-admission lease guard, `opencode-teleport` RPC).
   - `src/cli/` + `bin/teleport.ts`: standalone `teleport` CLI.
2. **Module granularity**: keep every file under `src/` small and single-responsibility (**80–220 lines target, 300 lines hard ceiling**), enforced by `test/hygiene/repo-layout.test.ts`.
3. **Fail-closed security**:
   - Every untrusted payload is typed `unknown` and validated before use.
   - Secret scanner refusals and errors must never echo raw secret values (`docs/ERRORS.md`).
   - Every failure code belongs to `TELEPORT_ERROR_CATALOG` in `src/core/errors/catalog.ts` and has a matching heading in `docs/ERRORS.md`.
4. **Tests**: every new test file carries an `admits: <algorithmic|boundary-io|integration>: <reason>` comment describing the failure mode it pins.
