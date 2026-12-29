# Architecture & Protocol (`teleport-bundle@1`)

## Planes

The package is partitioned into eight isolated planes under `src/`:

1. `src/core/` — Runtime-agnostic pure logic: types, branded IDs, `teleport-bundle@1` validation, secret scanner, pure POSIX ustar+gzip archive codec, lease FSM, and closed error catalog.
2. `src/git/` — Argv-only git subprocess execution, workspace capture, transactional workspace materialization with backup/rollback, and `O_EXCL`-locked `.git/teleport-leases.json` persistence.
3. `src/opencode/` — OpenCode V2 server HTTP client (`interrupt?resume=false`, `wait`, `export`, `import` with `409` backup-delete-import-rollback, active session listing, remote auto-resume prompt), `$XDG_STATE_HOME/opencode/service.json` local daemon auto-discovery, and CLI fallback/attach command builder (`opencode --server <url> --session <id>`).
4. `src/transport/` — Pluggable `TeleportTransport` interface with `byo-local`, `byo-rpc` (`/api/rpc/opencode-teleport/*`), `byo-rex` (`byo-rpc` through a tunnel that lasts for one call: check the host with `rex hosts check`, make a Rex session, copy `service.json` with `rex cp`, open `rex forward`, wait for an HTTP reply; success, an error, SIGINT, SIGTERM and SIGHUP all end the tunnel and the session; a push first reads the remote status and refuses a directory another session holds or that has unsaved work. A released remote lease carries a fingerprint of the files it exported, and the pulling machine records the release it restored; only that pair lets leftover files be reset), `byo-ssh`, and Sibylline Cloud (`cloud-credentials`, `cloud-auth`, `cloud-protocol`, `cloud-transport` including on-demand DAT minting via `/v1/demeter/runs/:id/attach`) adapters.
5. `src/engine/` — Transactional `teleportPush` (with `--clean` transcript-only mode and busy-session auto-resume), `teleportPull` (worktree-preserving on clean leases), `teleportOffload` (to the cloud, or to one Rex host, where resumes wait for the last push), `resolveAttachInfo`, and `teleportStatus` orchestrators.
6. `src/plugin/` — OpenCode V2 server plugin (`.`: prompt-admission lease enforcement and `TeleportRpc` methods/progress events) and native TUI plugin (`./tui`: `/teleport` slash command, Command Palette entries, interactive picker with the Rex hosts the server can reach, live progress toasts, footer status badge, and secret-free Rex handoff).
7. `src/cli/` + `bin/teleport.ts` — Standalone `teleport` CLI (`login`, `logout`, `whoami`, `push`, `pull`, `cloud`, `local`, `attach`, `offload`, `status`).
8. `src/bus/` — Optional handoff of the session's [eris](https://github.com/sibylline-labs/eris) event bus subscriptions, through the `eris` CLI.

## Event Bus Handoff

A session that subscribed to the eris event bus keeps its subscriptions across a cloud round trip. Without eris, a bus daemon or a subscription, every step below is skipped and the teleport is unchanged.

1. **Push, before quiesce**: `eris bus pause` stops local delivery. Events and messages are held on the hub for the next owner.
2. **Push, after the cloud run is `running`**: the cloud session attaches and the hub moves ownership. `teleport` waits up to 45 seconds for `away`, because this machine keeps the session on the roster, with its agent, issue and repo, until then. Keep the laptop online until the command returns.
3. **Push failure**: `eris bus resume` delivers what was held.
4. **Pull, after the session and lease are restored**: `eris bus resume` takes the session back. It gets what the cloud session did not ack, once, then new events.

The result's `bus` field (JSON) or `bus:` line says where the session ended up. An eris refusal is reported as `failed` and never fails the teleport.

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
