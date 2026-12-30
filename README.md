# @sibylline-labs/opencode-teleport

> **Experimental Branch (`spike/blood-core-benchmark`) — [Blood](https://blood-lang.org/) Core Port & Benchmark**
>
> This branch ports `src/core/` (secret scanner, POSIX ustar+gzip archive codec, `teleport-bundle@1` validation, transcript redaction/compaction trimming, model catalog resolution, and the single-writer lease FSM) to **[Blood](https://blood-lang.org/) `0.0.28`** under [`native/teleport_core/`](native/teleport_core/), with **100% verified cross-runtime parity** against Bun `1.5.0` and an **exhaustive `verify` model check** proving no dual-writer lease state is reachable.
>
> **Not for production release yet:** Blood is early pre-alpha with unaudited TLS/crypto, and OpenCode V2 plugins (`src/plugin/`) must remain JS/TS. This branch is a reproducible benchmark & formal-verification spike.
>
> ### Headline Numbers (macOS arm64 · Blood `0.0.28 --release` vs Bun `1.5.0` · 21 iters + warmup)
>
> | Workload | Input | Bun med | Blood med | Speedup |
> |---|---:|---:|---:|---:|
> | `teleport --version` (cold CLI spawn, 25×) | — | 48.93 ms | **1.53 ms** | **31.9×** |
> | `scan-untracked` (real repo: 116 files) | 708 KB | 3.18 ms | **0.35 ms** | **9.1×** |
> | `scan-untracked` (stress: 60 files, SIMD Teddy) | 6.19 MB | 12.07 ms | **1.52 ms** | **7.9×** |
> | `transcript-redact` (300 msgs, 15 secrets) | 4.88 MB | 12.00 ms | **1.59 ms** | **7.6×** |
> | `transcript-trim` (300 → 60 msgs) | 4.88 MB | 1.25 ms | **0.31 ms** | **4.0×** |
> | `scan-patch` (40-file unified diff) | 2.29 MB | 5.68 ms | **1.95 ms** | **2.9×** |
> | `archive-unpack` (base64 + gunzip + ustar) | 0.29 MB | 1.11 ms | **0.93 ms** | **1.2×** |
> | `bundle-validate` (`teleport-bundle@1` JSON) | 6.69 MB | **1.18 ms** | 1.39 ms | **0.85×** |
> | `archive-pack` (ustar + gzip L6 + base64) | 6.19 MB | **7.77 ms** | 10.92 ms | **0.71×** |
>
> **Takeaway:** Pure CPU hot paths (secret scanning, transcript redaction/trim) and cold CLI startup see **3×–32×** uplift in a 1.3 MB zero-runtime binary, plus built-in `verify` formal proofs on the single-writer lease protocol ([`native/teleport_core/core_tests.blood`](native/teleport_core/core_tests.blood)). End-to-end `teleport push`/`pull` latency remains I/O-bound (`git`, `opencode serve` HTTP, Rex tunnels, cloud polling), and Bun's native C `node:zlib` beats pure-Blood gzip compression (~1.4×–1.8× faster; Blood's gzip output is ~0.4% smaller on real code).
>
> **Reproduce locally** (requires [Blood `0.0.28`](https://blood-lang.org/), Clang 16+, and Bun):
> ```bash
> (cd native/teleport_core && blood check && blood test && blood build --release -o ./teleport_core)
> bun scripts/bench-blood-core.ts 21
> ```

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![OpenCode V2](https://img.shields.io/badge/OpenCode-V2%20Plugin%20%2B%20CLI-0ea5e9.svg)](https://opencode.ai)

Lossless bidirectional `local <-> remote` teleportation for live **OpenCode V2** sessions and dirty git workspaces. Move any active session—unpushed commits, staged/unstaged edits, untracked files, and full conversation transcript—to any remote `opencode serve` over HTTP/HTTPS, Tailscale, or SSH, then pull everything back with a single-writer lease preventing split-brain drift. Zero proprietary account required.

<p align="center">
  <img src="docs/assets/demo.svg" alt="OpenCode Teleport local to remote to local terminal demo" width="960" />
</p>

<p align="center">
  <sub>Animated SVG generated from a live scripted round-trip (<a href="docs/assets/demo.cast">asciinema v2 recording</a> · regenerate with <code>bun scripts/generate-demo.ts</code>).</sub>
</p>

## 60-Second Quick Start

### 1. Install

Requires [Bun](https://bun.sh) `>= 1.2.0` and `git`.

```bash
# Standalone CLI (installs `teleport` and `opencode-teleport`)
bun add -g @sibylline-labs/opencode-teleport

# OpenCode V2 plugin (adds to your global OpenCode config)
opencode plugin add @sibylline-labs/opencode-teleport
```

### 2. Teleport `local -> remote -> local` (CLI)

Set your local and remote `opencode serve` endpoints (`OPENCODE_SERVER_PASSWORD` / `OPENCODE_PASSWORD` and `TELEPORT_REMOTE_PASSWORD` if Basic auth is enabled):

```bash
export SESSION_ID="ses_..."
export LOCAL_SERVER="http://127.0.0.1:4096"
export REMOTE_SERVER="https://devbox.ts.net:4096"
export REMOTE_DIR="/workspace/my-app"
export TELEPORT_TRANSPORT="rpc"   # rpc | ssh | local
```

Then run the round-trip (every command in this block is verified verbatim in CI against the packed npm tarball):

<!-- readme-cli-quickstart:start -->
```bash
# 1. Verify the installed CLI binary
teleport --version
teleport --help

# 2. Check local git state and session leases
teleport status

# 3. Push the live session + dirty git workspace to a remote opencode serve
teleport push \
  --session "$SESSION_ID" \
  --server "$LOCAL_SERVER" \
  --remote "$REMOTE_SERVER" \
  --remote-dir "$REMOTE_DIR" \
  --transport "$TELEPORT_TRANSPORT"

# 4. Preview the OpenCode V2 attach command (omit --dry-run to attach interactively)
teleport attach \
  --remote "$REMOTE_SERVER" \
  --session "$SESSION_ID" \
  --remote-dir "$REMOTE_DIR" \
  --dry-run

# 5. Pull remote commits, dirty edits, and updated transcript back locally
teleport pull \
  --session "$SESSION_ID" \
  --server "$LOCAL_SERVER"
```
<!-- readme-cli-quickstart:end -->

> Tip: Add `--attach` to `teleport push` to jump straight into the remote TUI, or `--json` on any command for machine-readable output. You can also persist target defaults per repository in `.opencode-teleport.json`.

### 2b. Teleport to a Rex Host

If you use [Rex](https://www.superlogical.com/rex), name one of your hosts with `--rex-host <label>`. You give no URL, port or password: teleport reads them from the remote `opencode serve --service` and reaches it through a `rex forward` tunnel that closes when the command ends.

```bash
# Push to a host listed by `rex hosts list`
teleport push \
  --session "$SESSION_ID" \
  --rex-host devbox \
  --remote-dir /path/to/repo/on/devbox

# Open the remote session through a new tunnel
teleport attach --session "$SESSION_ID"

# Pull back; the host and directory come from the lease
teleport pull --session "$SESSION_ID"
```

The remote machine needs a running `opencode serve --service` that loads this plugin, and a clone of the repository at `--remote-dir`. `--rex-host` takes a label, not an address. A host that is unreachable, or whose address now leads to a different machine, is refused before anything is sent.

Ctrl-C closes the tunnel and exits with status 130. An interrupted push gives the session back to this machine; if the remote had already accepted it, the next push needs `--force`. An interrupted pull can simply be run again.

A push resets the directory on the host to the workspace you send. It is refused, before your local session is interrupted, when another teleported session is working there, or when the directory has uncommitted changes other than exactly the ones your last pull restored on this machine. `--force` overrides both. To recognise pulled-back files, the plugin on the host must be this version or newer; with an older one, the push is refused whenever there are uncommitted changes.

`teleport offload --to devbox --remote-dir <path>` moves the active sessions of this worktree together (`--to` is short for `--rex-host`). They share the one directory on the host, as they share it here, and resume once all of them have arrived. Pull the first one back normally. If its files changed on the host, the others are refused as diverged: their files are already back, so fetch their transcripts with `teleport pull --clean --force --session <id>`.

Set `TELEPORT_REX_HOST`, or `rexHost` in `.opencode-teleport.json`, for a default host to push to.

### 3. Use Inside OpenCode V2 (`/teleport`)

Add `@sibylline-labs/opencode-teleport` to `opencode.json` — zero `localServerUrl` or port config needed (it auto-discovers OpenCode V2's running background daemon via `$XDG_STATE_HOME/opencode/service.json`):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@sibylline-labs/opencode-teleport"]
}
```

The package exports both the server plugin (`.`) and native TUI plugin (`./tui`), so `/teleport` runs natively inside OpenCode's TUI with live progress toasts, interactive menus, and zero LLM turns burned:

- `/teleport` — opens the interactive TUI action picker (push to Cloud or a Rex host that answers, clean-checkout push, offload active local sessions, pull back, re-attach, status, sign in)
- `/teleport cloud` — pushes this session + dirty workspace to Sibylline Cloud, auto-resumes if mid-turn, and attaches in Rex (or opens a copy/Dash dialog in vanilla OpenCode); add `--clean` for transcript-only on a clean `origin` checkout, `--bg` to stay in background, or `--pause` to hold idle
- `/teleport <rex-host>` — pushes this session + dirty workspace to that [Rex host](#2b-teleport-to-a-rex-host), auto-resumes if mid-turn, and attaches in Rex; takes `--clean`, `--bg` and `--pause` too. The first push asks where the repository is on that host and remembers the answer; `--remote-dir` changes it
- `/teleport offload` — batch-offloads active local sessions to Cloud in background; `--to <rex-host>` sends this repository's sessions to a Rex host instead
- `/teleport pull` (alias: `/teleport local`) — pulls session + workspace back and refreshes the TUI transcript
- `/teleport attach` — mints a fresh short-lived attach credential and opens the remote session
- `/teleport status` — shows branch, dirty count, and active cloud/remote leases

The OpenCode server looks up Rex hosts, so it needs the `rex` command: on its `PATH`, or because it was started from a Rex terminal. Without Rex, or when Rex does not answer within a few seconds, the picker shows the Cloud entries alone.

For BYO remote `opencode serve` defaults over HTTP/Tailscale RPC, pass optional plugin options:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "@sibylline-labs/opencode-teleport",
      "options": {
        "defaultRemoteUrl": "https://devbox.ts.net:4096",
        "defaultRemoteDir": "/workspace/my-app",
        "defaultTransport": "rpc"
      }
    }
  ]
}
```

While a session's lease is `handed_off`, the plugin refuses local prompt admission to prevent accidental split-brain divergence until you pull the session back or pass `--force`.

## Zero-Config Sibylline Cloud

Want managed cloud sandboxes without running your own `opencode serve`? Sign in once via RFC-8628 device flow and teleport directly to Sibylline Cloud (both CLI and plugin auto-discover your running OpenCode daemon via `service.json` and default `--session` to `OPENCODE_SESSION_ID`):

```bash
# 1. Authenticate in your browser (stores 0600 host-bound credentials under ~/.config/opencode-teleport/credentials.json)
teleport login

# 2. Push your live session + dirty git workspace to a managed cloud sandbox and attach
teleport cloud --session "$SESSION_ID"
# Or push transcript-only onto a clean origin checkout (skips dirty local files):
teleport cloud --clean --session "$SESSION_ID"
# Or batch-offload other running local sessions to Cloud in background:
teleport offload --clean

# 3. Re-attach anytime (mints a fresh short-lived attach token) or pull back locally
teleport attach <run_id> --session "$SESSION_ID"
teleport local
teleport pull <run_id>

# Check login state or sign out
teleport whoami
teleport logout
```

A session that uses the [eris](https://github.com/sibylline-labs/eris) event bus keeps its subscriptions and messages across the round trip: the cloud session gets what you had not acked, and your laptop gets what the cloud session had not acked. Wait for `teleport cloud` to return before you close the lid. See [Event Bus Handoff](docs/ARCHITECTURE.md#event-bus-handoff).

## Transport Modes

| Mode | Flag | When to Use |
|---|---|---|
| `cloud` | `teleport cloud` / `--transport cloud` | Managed Sibylline Cloud sandboxes (`POST /v1/demeter/runs/teleport` and `/export`); zero remote server setup after `teleport login` |
| `rpc` | `--transport rpc` | Remote `opencode serve` loads `@sibylline-labs/opencode-teleport`; transfers workspace + session over HTTP/HTTPS/Tailscale via `/api/rpc/opencode-teleport/*` |
| `rex` | `--rex-host <label>` / `--to <label>` | Remote `opencode serve --service` loads the plugin on a [Rex](https://www.superlogical.com/rex) host; same RPC as `rpc`, through a `rex forward` tunnel opened for each command, with no URL, port or password to configure |
| `ssh` | `--ssh user@host` | Stock remote `opencode serve` without the plugin installed; materializes git workspace over SSH and transfers session over OpenCode HTTP API |
| `local` | `--transport local` | Second `opencode serve` on the same machine or shared filesystem |

## What Gets Teleported (`teleport-bundle@1`)

Every push or pull builds a strict-versioned, self-contained `teleport-bundle@1` envelope:

- **Unpushed git commits**: `git bundle` of `base_sha..HEAD` (capped at 25 MiB; omitted when `base_sha === head_sha`).
- **Dirty tracked edits**: unified diff (`git diff --binary HEAD`) plus exact staged and unstaged patches so `git status --porcelain` is restored identically.
- **Untracked non-ignored files**: deterministic gzipped POSIX ustar archive (capped at 10 MiB total; rejects binary files, symlinks, path traversal, and secret-scanner hits).
- **Live OpenCode V2 transcript**: quiesces the session (`interrupt?resume=false` + `wait`) before exporting `{ info, messages }` and re-importing with the exact `ses_...` ID preserved.
- **Single-writer lease**: atomic `.git/teleport-leases.json` handoff (`local_active -> handing_off -> handed_off -> local_active`) guards against split-brain edits.

## Security Guardrails

- **Fail-closed secret scanning**: blocks `.env`, `.secret.env`, `.dev-credentials`, private keys, cloud/provider tokens, and high-entropy secrets before anything leaves your machine—never printing raw secret values in errors or logs.
- **Strict size & archive caps**: enforces 25 MiB git bundle cap, 10 MiB untracked archive cap, 5 MiB per-file cap, binary NUL refusal, and ustar traversal/symlink refusal.
- **Host-bound credentials**: Basic auth headers are bound strictly to their configured origin and never forwarded across hosts.
- **Transactional rollback**: failed patch apply or session re-import restores the pre-operation git worktree and prior session backup automatically.

## Documentation

- [Documentation Index](docs/README.md)
- [Architecture & Protocol (`teleport-bundle@1`)](docs/ARCHITECTURE.md)
- [Error Catalog & Remediation](docs/ERRORS.md)
- [Repository Layout & Hygiene](docs/dev/LAYOUT.md)

## License

MIT — Copyright (c) 2026 Sibylline Labs
