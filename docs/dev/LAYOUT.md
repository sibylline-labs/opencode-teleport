# Repository Layout & Contributor Hygiene

This document defines the directory structure, module decomposition rules, and automated hygiene checks for `@sibylline-labs/opencode-teleport`.

## Directory Tree

```text
bin/
  teleport.ts                 # CLI executable entrypoint
src/
  index.ts                    # Root barrel (default export = OpenCode V2 server plugin + core exports)
  core/                       # Plane 1: Pure, runtime-agnostic types, security, archive, lease FSM, errors
    index.ts
    errors/
      catalog.ts              # Closed TeleportErrorCode catalog + exit codes
      teleport-error.ts       # TeleportError class (never embeds secret values)
      index.ts
    types/
      ids.ts                  # Branded SessionId, LeaseId, CommitSha validators
      bundle.ts               # teleport-bundle@1 types and cap constants
      validation.ts           # unknown -> TeleportBundleV1 strict validator
      index.ts
    security/
      patterns.ts             # Filename & content secret detection rules
      entropy.ts              # High-entropy assignments, and the names in code that are not one
      remote-url.ts           # Drops credentials from a git remote URL and spots a token in its path
      scanner.ts              # Fail-closed secret scanner (never echoes secret values)
      index.ts
    archive/
      ustar.ts                # Pure-TS POSIX ustar tar encoder/decoder
      untracked.ts            # Gzipped untracked archive codec + binary/size guards
      index.ts
    fleet/
      manifest.ts             # teleport-fleet@1 manifest types and strict validator
      members.ts              # Bus roster parser and who-launched-whom closure
      index.ts
    lease/
      state-machine.ts        # Single-writer lease transition funnel & invariants
      index.ts
    session/
      model.ts                # Local model catalog resolution (keep/remap/variant-drop/unavailable) & formatters
      transcript.ts           # Pre-compaction trim, lossless pull stitch, and credential redaction
      index.ts
  git/                        # Plane 2: Git execution, workspace capture/materialize, atomic lease store
    index.ts
    exec.ts                   # Argv-only Bun.spawn git runner
    inspect.ts                # Repo inspection, base_sha resolution, workspace fingerprint
    capture.ts                # Workspace -> bundle fields capture
    capture-lock.ts           # One capture at a time per repository, across its worktrees
    secret-scan.ts            # Secret scan of the sent patches and every unpushed commit
    materialize.ts            # Transactional bundle -> workspace restore with rollback
    lease-store.ts            # O_EXCL lockfile + atomic temp-rename .git/teleport-leases.json store
    worktree.ts               # Find, add and remove linked worktrees for a fleet pull
  opencode/                   # Plane 3: OpenCode V2 server HTTP/CLI client & service discovery
    index.ts
    auth.ts                   # Origin-bound Basic auth header builder
    client.ts                 # Quiesce (interrupt + wait), export, replace-import, model catalog, active sessions, prompt resume
    models.ts                 # GET /api/model catalog & plugin RPC error decoders
    sessions.ts               # Active & session-list payload parsers
    service-discovery.ts      # Auto-discovery of live $XDG_STATE_HOME/opencode/service.json
    cli-fallback.ts           # CLI export/import fallback & attach command builder
  transport/                  # Plane 4: BYO remote server & Sibylline Cloud transports
    index.ts
    types.ts                  # TeleportTransport interface & RemoteTarget types
    byo-local.ts              # Local/shared-FS + remote opencode serve transport
    byo-rpc.ts                # HTTP/HTTPS/Tailscale OpenCode V2 Plugin RPC transport
    byo-ssh.ts                # SSH + remote opencode serve transport
    byo-rex.ts                # byo-rpc over a Rex tunnel, one tunnel per call
    rex-cli.ts                # Finds `rex`; argv-only runner and error text
    rex-hosts.ts              # Host label lookup, reachability check and time-limited host list
    rex-service.ts            # Remote service.json copy and validation
    rex-tunnel.ts             # Rex session + forward lifecycle, readiness, SIGINT/SIGTERM/SIGHUP
    cloud-credentials.ts      # Host-bound 0600 credential store & Bearer header builder
    cloud-auth.ts             # RFC-8628 device authorization flow (/v1/device/*)
    cloud-protocol.ts         # Cloud error mapping, github.com remote guard, reply parsers
    cloud-transport.ts        # Sibylline Cloud teleport/export/attach polling adapter
  bus/                        # eris event bus handoff (optional; skipped when eris is absent)
    index.ts
    exec.ts                   # Argv-only `eris bus` call with a deadline
    handoff.ts                # Pause, wait for takeover, and resume a session's subscriptions
    roster.ts                 # The sessions live on the bus
  engine/                     # Plane 5: Transactional push, pull, offload, attach, status orchestrators
    index.ts
    progress.ts               # Structured progress event types
    push.ts                   # Push orchestrator (--clean, busy auto-resume, progress events)
    pull.ts                   # Pull orchestrator (worktree-preserving on clean leases)
    pull-model.ts             # Post-import local model lookup, provider remap & fallback warnings
    pull-target.ts            # Pull target, handed-off lease lookup & transport builder
    rex-batch.ts              # One readiness check and deferred resumes for a batch to a Rex host
    fleet-plan.ts             # Fleet discovery, scan of every member, and budget
    fleet-push.ts             # Parallel launch behind a gate that opens when all are packed
    fleet-status.ts           # Where each member is, from its lease and its run
    fleet-pull.ts             # Parallel restore, adding worktrees where one is missing
    fleet-store.ts            # Per-user fleet manifests
    fleet-failure.ts          # Per-member failures and the error for a lift that moved nothing
    offload.ts                # Multi-session batch offload & on-demand attach resolution
    status.ts
  plugin/                     # Plane 6: OpenCode V2 plugin (server + RPC + native ./tui)
    index.ts
    rpc.ts                    # Exported via "./rpc" (Rpc.define contract & progress events)
    rpc-rex.ts                # Rex host list & directory status shapes of the RPC contract
    commands.ts               # /teleport slash argument parser & local server resolver
    server.ts                 # Plugin.define server setup (prompt lease guard, TeleportRpc)
    server-handlers.ts        # Server RPC handlers for push, pull, sessions, Rex hosts, offload, login
    tui.ts                    # Exported via "./tui" (native TUI keymap slash & palette plugin)
    tui-actions.ts            # TUI push/pull actions with auth & clean-checkout recovery dialogs
    tui-attach.ts             # TUI cloud login & attach actions
    tui-menu.ts               # TUI /teleport dispatch & interactive menu
    tui-offload.ts            # TUI multi-session offload picker
    tui-post-push.ts          # Attach, copy or background after a push
    tui-rex.ts                # Rex host list, name lookup & remembered remote directories
    tui-handoff.ts            # Secret-free Rex handoff, clipboard copy, Dash link opener
    tui-slot.ts               # Optional prompt.footer.status cloud lease badge
  cli/                        # Plane 7: Standalone teleport CLI
    index.ts
    args.ts                   # Subcommand & flag parser
    attach.ts                 # Attach directly or through a Rex tunnel
    config.ts                 # Target/env/config resolver
    fleet-args.ts             # `teleport fleet` flag parser
    fleet-command.ts          # `teleport fleet push|status|pull` handler
    fleet-output.ts           # Fleet text & JSON formatters
    cloud-commands.ts         # login / logout / whoami CLI handlers
    help.ts                   # CLI version, global help, and per-subcommand help text
    output.ts                 # Text & JSON output formatters
    main.ts                   # CLI runner returning exact exit codes
rules/ast-grep/               # Static architectural & security rules (severity: error)
rule-tests/                   # Positive & negative ast-grep rule tests
docs/                         # User & contributor documentation
test/                         # Unit, hygiene, and live two-server E2E test suites
```

## Automated Invariants

- **LOC ceiling**: every `.ts` file under `src/` must stay at or below **300 lines** (`test/hygiene/repo-layout.test.ts`).
- **No flat feature monoliths**: `src/index.ts` is the only top-level file in `src/`.
- **Plane isolation**: `src/core/` must never import from `src/git`, `src/opencode`, `src/transport`, `src/engine`, `src/plugin`, `src/cli`, or `child_process` (`no-cross-plane-core-imports`).
- **No shell interpolation in git**: all git calls route through `src/git/exec.ts` argv arrays (`no-shell-interpolation-in-git`).
- **No raw secrets in errors**: error details never carry secret-valued keys (`no-raw-secret-in-error`).
- **Error catalog parity**: every `TeleportErrorCode` has a matching `## <code>` section in `docs/ERRORS.md`.
