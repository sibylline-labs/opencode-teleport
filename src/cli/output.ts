import { readFileSync } from "node:fs";
import { toSafeErrorSummary } from "../core/index";
import type { TeleportPullResult, TeleportPushResult, TeleportStatusResult } from "../engine/index";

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
  push, cloud     Quiesce session, bundle dirty git state + transcript, and hand off to remote
  pull, local     Quiesce remote session, pull commits/diffs/transcript back, and reclaim lease
  attach          Attach local OpenCode V2 client to a remote session (--server / --session)
  status          Show local git state and .git/teleport-leases.json status

FLAGS
  --session, -s <ses_id>         Explicit OpenCode session ID
  --dir, -d <path>               Local repository directory (default: cwd)
  --server <url>                 Local opencode serve URL (or OPENCODE_SERVER_URL)
  --password <pw>                Local server Basic auth password (or OPENCODE_SERVER_PASSWORD)
  --remote <url>                 Remote opencode serve URL (or TELEPORT_REMOTE_URL)
  --remote-password <pw>         Remote server password (or TELEPORT_REMOTE_PASSWORD)
  --remote-dir <path>            Remote repository directory (or TELEPORT_REMOTE_DIR)
  --ssh <user@host>              SSH host for stock remote opencode serve transport
  --transport <local|rpc|ssh>    Explicit BYO transport adapter
  --max-untracked-bytes <n>      Override max untracked archive byte cap (default: 10 MiB)
  --attach                       Launch opencode --server <remote> --session <id> after push
  --force                        Override single-writer lease or divergence guard
  --dry-run                      Print attach command without executing
  --json                         Emit machine-readable JSON output
  --help, -h                     Show this help message
  --version, -v                  Show CLI version
`;

export function formatPushResult(result: TeleportPushResult, asJson: boolean): string {
  if (asJson) return JSON.stringify(result, null, 2);
  return [
    `Teleported session ${result.sessionId} -> ${result.remoteUrl}`,
    `  branch:    ${result.branch} (${result.headSha.slice(0, 8)})`,
    `  lease:     ${result.leaseId} (local lease = handed_off)`,
    `  transport: ${result.transport}`,
    `  attach:    ${result.attachCommand.join(" ")}`,
  ].join("\n");
}

export function formatPullResult(result: TeleportPullResult, asJson: boolean): string {
  if (asJson) return JSON.stringify(result, null, 2);
  return [
    `Pulled session ${result.sessionId} back locally`,
    `  branch:   ${result.branch} (${result.headSha.slice(0, 8)})`,
    `  lease:    ${result.leaseId} (local lease = local_active)`,
    `  messages: ${result.messageCount}`,
  ].join("\n");
}

export function formatStatusResult(result: TeleportStatusResult, asJson: boolean): string {
  if (asJson) return JSON.stringify(result, null, 2);
  const lines = [
    `Workspace: ${result.worktreeRoot}`,
    `  branch:  ${result.branch} (${result.headSha.slice(0, 8)})`,
    `  dirty:   ${result.dirtyCount} path(s)`,
  ];
  const entries = Object.values(result.leases.sessions);
  if (entries.length === 0) {
    lines.push("  leases:  none");
  } else {
    lines.push("  leases:");
    for (const lease of entries) {
      const target = lease.remote !== null ? ` -> ${lease.remote.url}` : "";
      lines.push(`    - ${lease.session_id}: ${lease.state}${target}`);
    }
  }
  return lines.join("\n");
}

export function formatErrorOutput(error: unknown, asJson: boolean): string {
  const safe = toSafeErrorSummary(error);
  if (asJson) return JSON.stringify({ error: safe }, null, 2);
  const lines = [`error [${safe.code}]: ${safe.message}`];
  const secrets = safe.details?.rejected?.secrets;
  if (secrets !== undefined && secrets.length > 0) {
    for (const hit of secrets) {
      const loc = hit.line !== undefined ? `:${hit.line}` : "";
      lines.push(`  - ${hit.path}${loc} [${hit.ruleId}] ${hit.reason}`);
    }
  }
  return lines.join("\n");
}
