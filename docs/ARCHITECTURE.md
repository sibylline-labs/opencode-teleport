# Architecture & Protocol (`teleport-bundle@1`)

## Planes

The package is partitioned into seven isolated planes under `src/`:

1. `src/core/` — Runtime-agnostic pure logic: types, branded IDs, `teleport-bundle@1` validation, secret scanner, pure POSIX ustar+gzip archive codec, lease FSM, and closed error catalog.
2. `src/git/` — Argv-only git subprocess execution, workspace capture, transactional workspace materialization with backup/rollback, and `O_EXCL`-locked `.git/teleport-leases.json` persistence.
3. `src/opencode/` — OpenCode V2 server HTTP client (`interrupt?resume=false`, `wait`, `export`, `import` with `409` backup-delete-import-rollback) and CLI fallback/attach command builder (`opencode --server <url> --session <id>`).
4. `src/transport/` — Pluggable `TeleportTransport` interface with `byo-local`, `byo-rpc` (`/api/rpc/opencode-teleport/*`), `byo-ssh`, and Sibylline Cloud (`cloud-credentials`, `cloud-auth`, `cloud-protocol`, `cloud-transport`) adapters.
5. `src/engine/` — Transactional `teleportPush`, `teleportPull`, and `teleportStatus` orchestrators.
6. `src/plugin/` — OpenCode V2 server plugin (`Plugin.define`) registering `/teleport`, prompt-admission lease enforcement (`session.hook("prompt")`), and `TeleportRpc` (`Rpc.define`).
7. `src/cli/` + `bin/teleport.ts` — Standalone `teleport` CLI (`login`, `logout`, `whoami`, `push`, `pull`, `cloud`, `local`, `attach`, `status`).

## `teleport-bundle@1` Envelope

| Field | Type | Constraints |
|---|---|---|
| `version` | `"teleport-bundle@1"` | Strict literal check |
| `repo` | `{ remote_url, branch, base_sha, head_sha }` | Validated commit SHAs; `base_sha` verified present in target before apply |
| `git_bundle` | `string \| null` | Base64 `git bundle create base_sha..HEAD`, <= 25 MiB decoded; `null` when `base_sha === head_sha` |
| `worktree_patch` | `string` | `git diff --binary HEAD`, <= 10 MiB |
| `staged_patch` | `string` (optional) | `git diff --cached --binary HEAD` for exact index restoration |
| `unstaged_patch` | `string` (optional) | `git diff --binary` for exact unstaged restoration |
| `untracked_archive` | `string \| null` | Base64 gzipped POSIX ustar tar of untracked non-ignored files, <= 10 MiB uncompressed; rejects binaries, symlinks, path traversal, and secret hits |
| `session` | `{ info, messages }` | OpenCode V2 session export payload preserving exact `ses_...` ID |
| `lease` | `{ lease_id, from_host, issued_at }` | Single-writer handoff token |

## Single-Writer Lease State Machine

Each session in `.git/teleport-leases.json` follows a strict state machine protected by an `O_EXCL` lockfile and atomic temp-file rename:

- **Local side**: `local_active` -> `handing_off(op_token)` -> `handed_off(lease_id, remote, handoff_fingerprint)` -> `local_active`.
  - If push fails at any step before remote commit, a compensating transition restores `handing_off(op_token) -> local_active`.
  - While `handed_off`, unforced pushes and OpenCode prompt admissions on the vacated copy are refused.
  - On pull, local workspace divergence against `handoff_fingerprint` is refused unless `--force` is passed.
- **Remote side**: `remote_active(lease_id, from_host)` -> `released(lease_id)` on pull export.
