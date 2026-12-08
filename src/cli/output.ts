import { readFileSync } from "node:fs";
import type { BusState } from "../bus/index";
import { toSafeErrorSummary } from "../core/index";
import type { TeleportPullResult, TeleportPushResult, TeleportStatusResult } from "../engine/index";
import type { CloudCredentialSummary } from "../transport/index";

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
  cloud           Push live session + dirty git workspace to Sibylline Cloud (zero-config)
  local           Pull handed-off session + git workspace back from cloud or remote server
  push            Push live session + dirty git workspace to a remote server or cloud
  pull [runId]    Pull session + git workspace back (by cloud run ID or --session)
  attach          Attach local OpenCode V2 client to a remote session (--server / --session)
  status          Show local git state and .git/teleport-leases.json status

FLAGS
  --session, -s <ses_id>              Explicit OpenCode session ID
  --run <run_id>                      Explicit Sibylline Cloud run ID (26-char ULID)
  --dir, -d <path>                    Local repository directory (default: cwd)
  --server <url>                      Local opencode serve URL (or OPENCODE_SERVER_URL)
  --password <pw>                     Local server Basic auth password (or OPENCODE_SERVER_PASSWORD)
  --remote <url>                      Remote opencode serve URL (or TELEPORT_REMOTE_URL)
  --remote-password <pw>              Remote server password (or TELEPORT_REMOTE_PASSWORD)
  --remote-dir <path>                 Remote repository directory (or TELEPORT_REMOTE_DIR)
  --url, --cloud-url <url>            Sibylline Cloud API URL (default: https://api.sibylline.group)
  --device <name>                     Device label shown during 'teleport login'
  --ssh <user@host>                   SSH host for stock remote opencode serve transport
  --transport <cloud|local|rpc|ssh>   Explicit transport adapter
  --max-untracked-bytes <n>           Override max untracked archive byte cap (default: 10 MiB)
  --attach                            Launch opencode --server <remote> --session <id> after push
  --no-attach                         Skip auto-attach after 'teleport cloud'
  --no-browser                        Print login URL without opening a browser window
  --force                             Override single-writer lease or divergence guard
  --dry-run                           Print attach command without executing
  --json                              Emit machine-readable JSON output
  --help, -h                          Show this help message
  --version, -v                       Show CLI version
`;

const BUS_LINES: Readonly<Record<Exclude<BusState, "none">, string>> = {
  away: "handed over to the cloud session",
  paused: "paused; the cloud session has not taken over yet",
  local: "delivered to this machine",
  failed: "eris refused the handoff (see 'eris bus status')",
};

function busLine(state: BusState | undefined, pad: string): string[] {
  return state === undefined || state === "none" ? [] : [`  ${"bus:".padEnd(pad.length)}${BUS_LINES[state]}`];
}

export function formatPushResult(result: TeleportPushResult, asJson: boolean): string {
  // Never serialize attachPassword / dat_token to stdout or JSON output.
  const safe = {
    sessionId: result.sessionId,
    ...(result.runId !== undefined ? { runId: result.runId } : {}),
    leaseId: result.leaseId,
    branch: result.branch,
    baseSha: result.baseSha,
    headSha: result.headSha,
    remoteUrl: result.remoteUrl,
    remoteDirectory: result.remoteDirectory,
    transport: result.transport,
    attachCommand: result.attachCommand,
    ...(result.attachExpiresAt !== undefined ? { attachExpiresAt: result.attachExpiresAt } : {}),
    ...(result.bus !== undefined ? { bus: result.bus } : {}),
  };
  if (asJson) return JSON.stringify(safe, null, 2);
  const lines = [`Teleported session ${result.sessionId} -> ${result.remoteUrl}`];
  if (result.runId !== undefined) lines.push(`  run:       ${result.runId}`);
  lines.push(
    `  branch:    ${result.branch} (${result.headSha.slice(0, 8)})`,
    `  lease:     ${result.leaseId} (local lease = handed_off)`,
    `  transport: ${result.transport}`,
    `  attach:    ${result.attachCommand.join(" ")}`,
  );
  if (result.runId !== undefined) lines.push(`  pull:      teleport pull ${result.runId}`);
  lines.push(...busLine(result.bus, "attach:    "));
  return lines.join("\n");
}

export function formatPullResult(result: TeleportPullResult, asJson: boolean): string {
  if (asJson) return JSON.stringify(result, null, 2);
  const lines = [`Pulled session ${result.sessionId} back locally`];
  if (result.runId !== undefined) lines.push(`  run:      ${result.runId}`);
  lines.push(
    `  branch:   ${result.branch} (${result.headSha.slice(0, 8)})`,
    `  lease:    ${result.leaseId} (local lease = local_active)`,
    `  messages: ${result.messageCount}`,
  );
  lines.push(...busLine(result.bus, "messages: "));
  return lines.join("\n");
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
      const runHint = lease.remote?.runId !== undefined ? ` [run ${lease.remote.runId}]` : "";
      lines.push(`    - ${lease.session_id}: ${lease.state}${target}${runHint}`);
    }
  }
  return lines.join("\n");
}

export function formatCloudLoginResult(summary: CloudCredentialSummary, asJson: boolean): string {
  if (asJson) return JSON.stringify(summary, null, 2);
  const lines = [`Signed in to Sibylline Cloud (${summary.apiUrl})`];
  if (summary.name !== undefined) lines.push(`  token:   ${summary.name}`);
  if (summary.scopes !== undefined && summary.scopes.length > 0) lines.push(`  scopes:  ${summary.scopes.join(", ")}`);
  if (summary.expiresAt !== undefined) lines.push(`  expires: ${summary.expiresAt}`);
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
