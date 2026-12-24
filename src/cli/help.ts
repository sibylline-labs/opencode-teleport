import { readFileSync } from "node:fs";
import type { HelpTopic } from "./args";

function loadPackageVersion(): string {
  const raw = readFileSync(new URL("../../package.json", import.meta.url), "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
    const version = (parsed as Record<string, unknown>)["version"];
    if (typeof version === "string" && version.length > 0) return version;
  }
  return "0.0.0";
}

export const CLI_VERSION = loadPackageVersion();

export const CLI_HELP_TEXT = `teleport (v${CLI_VERSION}) — Lossless OpenCode V2 session & workspace teleportation

USAGE
  teleport <command> [flags]

COMMANDS
  login           Sign in to Sibylline Cloud via browser device flow (RFC 8628)
  logout          Remove saved Sibylline Cloud credentials for the target host
  whoami          Show current Sibylline Cloud login status
  cloud           Push live session + workspace to Sibylline Cloud (zero-config)
  local           Pull handed-off session + workspace back from cloud or remote server
  push            Push live session + dirty git workspace to a remote server or cloud
  pull [runId]    Pull session + git workspace back (by cloud run ID or --session)
  attach [runId]  Attach local OpenCode V2 client to a cloud run or remote session
  offload         Batch-offload active local sessions to Sibylline Cloud or a Rex host in background
  fleet           Lift a lead session and the sessions it launched to Cloud together, and back
  status          Show local git state and .git/teleport-leases.json status

FLAGS
  --session, -s <ses_id>              OpenCode session ID (defaults to OPENCODE_SESSION_ID)
  --run <run_id>                      Explicit Sibylline Cloud run ID (26-char ULID)
  --dir, -d <path>                    Local repository directory (default: cwd)
  --server <url>                      Local server URL (auto-discovers service.json by default)
  --password <pw>                     Local server password (auto-discovers service.json by default)
  --remote <url>                      Remote opencode serve URL (or TELEPORT_REMOTE_URL)
  --remote-password <pw>              Remote server password (or TELEPORT_REMOTE_PASSWORD)
  --remote-dir <path>                 Remote repository directory (or TELEPORT_REMOTE_DIR)
  --url, --cloud-url <url>            Sibylline Cloud API URL (default: https://api.sibylline.group)
  --device <name>                     Device label shown during 'teleport login'
  --ssh <user@host>                   SSH host for stock remote opencode serve transport
  --to, --rex-host <label>            Rex host to reach through a tunnel (selects the rex transport)
  --transport <cloud|local|rex|rpc|ssh>  Explicit transport adapter
  --max-untracked-bytes <n>           Override max untracked archive byte cap (default: 10 MiB)
  --clean, --session-only             Transcript-only push/pull on clean origin branch (skip dirty files)
  --bg, --detach, --no-attach         Skip auto-attach after push/cloud
  --pause, --no-resume                Keep destination session idle instead of auto-resuming active/interrupted turns
  --all, --all-active                 Offload all active local sessions
  --attach                            Launch opencode --server <remote> --session <id> after push
  --no-browser                        Print login URL without opening a browser window
  --force                             Override single-writer lease or divergence guard
  --dry-run                           Print attach command without executing
  --json                              Emit machine-readable JSON output
  --help, -h                          Show this help message
  --version, -v                       Show CLI version
`;

const SUBCOMMAND_HELP: Readonly<Record<HelpTopic, string>> = {
  login: `teleport login — Sign in to Sibylline Cloud via browser device flow (RFC 8628)

USAGE
  teleport login [flags]

FLAGS
  --url, --cloud-url <url>   Sibylline Cloud API URL (default: https://api.sibylline.group)
  --device <name>            Device label shown during sign-in
  --no-browser               Print login URL without opening a browser window
  --json                     Emit machine-readable JSON output
  --help, -h                 Show help for login`,

  logout: `teleport logout — Remove saved Sibylline Cloud credentials for the target host

USAGE
  teleport logout [flags]

FLAGS
  --url, --cloud-url <url>   Sibylline Cloud API URL (default: https://api.sibylline.group)
  --json                     Emit machine-readable JSON output
  --help, -h                 Show help for logout`,

  whoami: `teleport whoami — Show current Sibylline Cloud login status

USAGE
  teleport whoami [flags]

FLAGS
  --url, --cloud-url <url>   Sibylline Cloud API URL (default: https://api.sibylline.group)
  --json                     Emit machine-readable JSON output
  --help, -h                 Show help for whoami`,

  cloud: `teleport cloud — Push live session + workspace to Sibylline Cloud

USAGE
  teleport cloud [--session <ses_id>] [flags]

FLAGS
  --session, -s <ses_id>       OpenCode session ID (defaults to OPENCODE_SESSION_ID)
  --dir, -d <path>             Local repository directory (default: cwd)
  --server <url>               Local opencode serve URL (auto-discovers service.json)
  --password <pw>              Local server password (auto-discovers service.json)
  --url, --cloud-url <url>     Sibylline Cloud API URL (default: https://api.sibylline.group)
  --max-untracked-bytes <n>    Override max untracked archive byte cap (default: 10 MiB)
  --clean, --session-only      Clone clean origin branch + transcript only (skip dirty local files)
  --bg, --detach, --no-attach  Skip auto-attach after 'teleport cloud'
  --pause, --no-resume         Do not auto-resume an active turn on the remote host
  --attach                     Launch opencode --server <remote> --session <id> after push
  --force                      Override single-writer lease or divergence guard
  --json                       Emit machine-readable JSON output
  --help, -h                   Show help for cloud`,

  local: `teleport local — Pull handed-off session + workspace back from cloud or remote server

USAGE
  teleport local [runId] [flags]

FLAGS
  --session, -s <ses_id>              Explicit OpenCode session ID
  --run <run_id>                      Explicit Sibylline Cloud run ID (26-char ULID)
  --dir, -d <path>                    Local repository directory (default: cwd)
  --server <url>                      Local opencode serve URL (auto-discovers service.json)
  --password <pw>                     Local server password (auto-discovers service.json)
  --remote <url>                      Remote opencode serve URL (or TELEPORT_REMOTE_URL)
  --remote-password <pw>              Remote server password (or TELEPORT_REMOTE_PASSWORD)
  --remote-dir <path>                 Remote repository directory (or TELEPORT_REMOTE_DIR)
  --url, --cloud-url <url>            Sibylline Cloud API URL (default: https://api.sibylline.group)
  --ssh <user@host>                   SSH host for stock remote opencode serve transport
  --to, --rex-host <label>            Rex host to reach through a tunnel (selects the rex transport)
  --transport <cloud|local|rex|rpc|ssh>  Explicit transport adapter
  --clean, --session-only             Import transcript only without modifying local working tree
  --pause, --no-resume                Keep local session idle instead of auto-resuming an interrupted turn
  --force                             Override single-writer lease or divergence guard
  --json                              Emit machine-readable JSON output
  --help, -h                          Show help for local`,

  push: `teleport push — Push live session + dirty git workspace to a remote server or cloud

USAGE
  teleport push [--session <ses_id>] [flags]

FLAGS
  --session, -s <ses_id>              OpenCode session ID (defaults to OPENCODE_SESSION_ID)
  --dir, -d <path>                    Local repository directory (default: cwd)
  --server <url>                      Local opencode serve URL (auto-discovers service.json)
  --password <pw>                     Local server password (auto-discovers service.json)
  --remote <url>                      Remote opencode serve URL (or TELEPORT_REMOTE_URL)
  --remote-password <pw>              Remote server password (or TELEPORT_REMOTE_PASSWORD)
  --remote-dir <path>                 Remote repository directory (or TELEPORT_REMOTE_DIR)
  --url, --cloud-url <url>            Sibylline Cloud API URL (default: https://api.sibylline.group)
  --ssh <user@host>                   SSH host for stock remote opencode serve transport
  --to, --rex-host <label>            Rex host to reach through a tunnel (selects the rex transport)
  --transport <cloud|local|rex|rpc|ssh>  Explicit transport adapter
  --max-untracked-bytes <n>           Override max untracked archive byte cap (default: 10 MiB)
  --clean, --session-only             Transcript-only push on clean origin branch
  --bg, --detach, --no-attach         Skip auto-attach when pushing to cloud
  --pause, --no-resume                Keep remote session idle instead of auto-resuming
  --attach                            Launch opencode --server <remote> --session <id> after push
  --force                             Override single-writer lease or divergence guard
  --json                              Emit machine-readable JSON output
  --help, -h                          Show help for push`,

  pull: `teleport pull — Pull session + git workspace back (by cloud run ID or --session)

USAGE
  teleport pull [runId] [flags]

FLAGS
  --session, -s <ses_id>              Explicit OpenCode session ID
  --run <run_id>                      Explicit Sibylline Cloud run ID (26-char ULID)
  --dir, -d <path>                    Local repository directory (default: cwd)
  --server <url>                      Local opencode serve URL (auto-discovers service.json)
  --password <pw>                     Local server password (auto-discovers service.json)
  --remote <url>                      Remote opencode serve URL (or TELEPORT_REMOTE_URL)
  --remote-password <pw>              Remote server password (or TELEPORT_REMOTE_PASSWORD)
  --remote-dir <path>                 Remote repository directory (or TELEPORT_REMOTE_DIR)
  --url, --cloud-url <url>            Sibylline Cloud API URL (default: https://api.sibylline.group)
  --ssh <user@host>                   SSH host for stock remote opencode serve transport
  --to, --rex-host <label>            Rex host to reach through a tunnel (selects the rex transport)
  --transport <cloud|local|rex|rpc|ssh>  Explicit transport adapter
  --clean, --session-only             Import transcript only without touching local git worktree
  --pause, --no-resume                Keep local session idle instead of auto-resuming an interrupted turn
  --force                             Override single-writer lease or divergence guard
  --json                              Emit machine-readable JSON output
  --help, -h                          Show help for pull`,

  attach: `teleport attach — Attach local OpenCode V2 client to a cloud run or remote session

USAGE
  teleport attach [runId] [--session <ses_id>] [flags]

FLAGS
  --session, -s <ses_id>              Explicit OpenCode session ID
  --run <run_id>                      Sibylline Cloud run ID (mints fresh attach token automatically)
  --url, --cloud-url <url>            Sibylline Cloud API URL (default: https://api.sibylline.group)
  --remote <url>                      Remote opencode serve URL (or TELEPORT_REMOTE_URL)
  --remote-password <pw>              Remote server password (or TELEPORT_REMOTE_PASSWORD)
  --remote-dir <path>                 Remote repository directory (or TELEPORT_REMOTE_DIR)
  --rex-host <label>                  Rex host to attach through (default: the one in the session's lease)
  --dir, -d <path>                    Local repository directory (default: cwd)
  --dry-run                           Print attach command without executing
  --json                              Emit machine-readable JSON output
  --help, -h                          Show help for attach`,

  offload: `teleport offload — Batch-offload active local sessions to Sibylline Cloud or a Rex host in background

USAGE
  teleport offload [--all-active | --session <ses_id> ...] [flags]

FLAGS
  --session, -s <ses_id>       Session ID to offload (repeatable; defaults to other active sessions)
  --all, --all-active          Include all active sessions (including current)
  --to, --rex-host <label>     Offload to this Rex host instead of Cloud (this worktree's sessions only)
  --remote-dir <path>          Repository directory on the Rex host (or TELEPORT_REMOTE_DIR)
  --clean, --session-only      Clone clean origin branch + transcript only (skip dirty local files)
  --pause, --no-resume         Do not auto-resume active turns on the remote host
  --dir, -d <path>             Local repository directory (default: cwd)
  --server <url>               Local opencode serve URL (auto-discovers service.json)
  --url, --cloud-url <url>     Sibylline Cloud API URL (default: https://api.sibylline.group)
  --force                      Override existing single-writer leases
  --json                       Emit machine-readable JSON output
  --help, -h                   Show help for offload`,

  fleet: `teleport fleet — Lift a lead session and the sessions it launched to Cloud together, and back

USAGE
  teleport fleet push [--session <ses_id>] [flags]
  teleport fleet status [--fleet <flt_id>] [flags]
  teleport fleet pull [--fleet <flt_id> | --manifest <file>] [flags]

  The fleet is read from the eris event bus: every session the lead launched, and any they launched.
  'push' scans every member first. If one fails, nothing moves. Run it from outside the fleet's sessions.

PUSH FLAGS
  --session, -s <ses_id>       Lead session (defaults to the only one that launched others)
  --exclude <ses_id>           Leave this session on this machine (repeatable)
  --worktree <ses_id>=<path>   Where a session works, if not where it started (repeatable)
  --dry-run                    Scan, then show the runs and the budget cap without launching
  --max-untracked-bytes <n>    Override max untracked archive byte cap (default: 10 MiB)

PULL FLAGS
  --fleet <flt_id>             Fleet to pull or show (defaults to the only one in the cloud)
  --manifest <file>            Fleet manifest copied from the machine that lifted it
  --force                      Override single-writer lease or divergence guard

SHARED FLAGS
  --clean, --session-only      Move transcripts only; leave local files alone
  --pause, --no-resume         Keep sessions idle instead of resuming interrupted turns
  --dir, -d <path>             Directory whose bus and config apply; on pull, the clone to add worktrees to
  --server <url>               Local opencode serve URL (auto-discovers service.json)
  --password <pw>              Local server password (auto-discovers service.json)
  --url, --cloud-url <url>     Sibylline Cloud API URL (default: https://api.sibylline.group)
  --json                       Emit machine-readable JSON output
  --help, -h                   Show help for fleet`,

  status: `teleport status — Show local git state and .git/teleport-leases.json status

USAGE
  teleport status [flags]

FLAGS
  --session, -s <ses_id>   Filter or inspect a specific OpenCode session ID
  --dir, -d <path>         Local repository directory (default: cwd)
  --json                   Emit machine-readable JSON output
  --help, -h               Show help for status`,
};

export function formatHelpText(topic?: HelpTopic): string {
  return topic !== undefined ? SUBCOMMAND_HELP[topic] : CLI_HELP_TEXT;
}
