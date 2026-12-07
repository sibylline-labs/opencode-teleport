# @sibylline-labs/opencode-teleport

Lossless bidirectional `local <-> remote` teleportation for live **OpenCode V2** sessions and dirty git workspaces. Works with any remote `opencode serve` instance over HTTP/HTTPS, Tailscale, or SSH — zero proprietary account required.

## What Gets Teleported (`teleport-bundle@1`)

Every push or pull captures a strict-versioned, self-contained `teleport-bundle@1` envelope:

- **Unpushed git commits**: `git bundle` of `base_sha..HEAD` (bounded to 25 MiB; omitted when `base_sha === head_sha`).
- **Dirty tracked edits**: unified diff (`git diff --binary HEAD`) plus exact staged and unstaged patches so `git status --porcelain` is restored identically.
- **Untracked non-ignored files**: deterministic gzipped POSIX ustar archive (bounded to 10 MiB total; rejects binary files, symlinks, path traversal, and secret-scanner hits).
- **Live OpenCode V2 transcript**: quiesces the session (`interrupt?resume=false` + `wait`) before exporting the full `{ info, messages }` transcript and re-importing with the exact `ses_...` ID preserved.
- **Single-writer lease**: atomic `.git/teleport-leases.json` handoff prevents accidental split-brain writes on the vacated copy.

## Quick Start

### Install

```bash
bun add @sibylline-labs/opencode-teleport
```

### Enable as an OpenCode V2 Plugin

Add `@sibylline-labs/opencode-teleport` to `opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "@sibylline-labs/opencode-teleport",
      "options": {
        "defaultRemoteUrl": "http://my-remote-box:4096",
        "defaultRemoteDir": "/workspace/my-repo",
        "defaultTransport": "rpc"
      }
    }
  ]
}
```

Inside any OpenCode V2 session, run:

- `/teleport push --remote http://my-remote-box:4096 --remote-dir /workspace/my-repo` (alias: `/teleport cloud`)
- `/teleport pull` (alias: `/teleport local`)
- `/teleport status`

While a session's lease is `handed_off`, the plugin refuses local prompt admission to prevent split-brain divergence until you pull the session back or override explicitly.

### Standalone CLI

```bash
# Push a live session + dirty git workspace to a remote opencode serve
teleport push \
  --session ses_... \
  --server http://127.0.0.1:4096 \
  --remote http://remote-box:4096 \
  --remote-dir /workspace/repo \
  --attach

# Check local lease & workspace status
teleport status

# Pull remote commits, dirty edits, and updated session transcript back locally
teleport pull \
  --session ses_... \
  --server http://127.0.0.1:4096

# Attach directly to a remote session via OpenCode V2
teleport attach --remote http://remote-box:4096 --session ses_... --remote-dir /workspace/repo
```

### Transport Modes

| Mode | Flag | When to Use |
|---|---|---|
| `rpc` | `--transport rpc` | Remote `opencode serve` runs `@sibylline-labs/opencode-teleport`; transfers over pure HTTP/HTTPS/Tailscale via `/api/rpc/opencode-teleport/*` |
| `ssh` | `--ssh user@host` | Stock remote `opencode serve` without the plugin installed; materializes workspace over SSH and transfers session over OpenCode HTTP API |
| `local` | `--transport local` | Second `opencode serve` on the same machine or shared filesystem |

## Security Guardrails

- **Fail-closed secret scanning**: blocks `.env`, `.secret.env`, `.dev-credentials`, private keys, cloud/provider tokens, and high-entropy secrets before anything leaves the machine — and never prints raw secret values in errors or logs.
- **Strict size & archive caps**: enforces 25 MiB git bundle cap, 10 MiB untracked archive cap, binary file refusal, and ustar path-traversal/symlink refusal.
- **Host-bound credentials**: Basic auth headers are strictly bound to their configured server origin and never forwarded across hosts.
- **Transactional rollback**: failed patch apply or session re-import restores the pre-operation git worktree and session backup automatically.

## Documentation

- [Documentation Index](docs/README.md)
- [Architecture & Protocol](docs/ARCHITECTURE.md)
- [Error Catalog & Remediation](docs/ERRORS.md)
- [Repository Layout & Hygiene](docs/dev/LAYOUT.md)

## License

MIT — Copyright (c) 2026 Sibylline Labs
