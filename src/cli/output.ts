import type { BusState } from "../bus/index";
import { formatModelRemap, toSafeErrorSummary } from "../core/index";
import type {
  TeleportOffloadResult,
  TeleportPullResult,
  TeleportPushResult,
  TeleportStatusResult,
} from "../engine/index";
import type { CloudCredentialSummary } from "../transport/index";
export { CLI_HELP_TEXT, CLI_VERSION, formatHelpText } from "./help";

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
  if (result.modelRemap !== undefined) {
    lines.push(`  model:    ${formatModelRemap(result.modelRemap)}`);
  }
  if (result.modelWarning !== undefined) {
    lines.push(`  warning:  ${result.modelWarning}`);
  }
  if (result.resumed) {
    lines.push("  resumed:  yes");
  }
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

export function formatOffloadResult(result: TeleportOffloadResult, asJson: boolean): string {
  const safe = {
    succeeded: result.succeeded.map((r) => ({
      sessionId: r.sessionId,
      ...(r.runId !== undefined ? { runId: r.runId } : {}),
      remoteUrl: r.remoteUrl,
      resumed: r.resumed,
      clean: r.clean,
    })),
    failed: result.failed,
  };
  if (asJson) return JSON.stringify(safe, null, 2);
  const lines = [`Offloaded ${result.succeeded.length} session(s) to ${result.rexHost ?? "Cloud"} (${result.failed.length} failed)`];
  for (const ok of result.succeeded) {
    lines.push(`  + ${ok.sessionId} -> ${ok.runId ?? ok.remoteUrl}${ok.resumed ? " (resumed)" : ""}`);
  }
  for (const err of result.failed) {
    lines.push(`  x ${err.sessionId} [${err.code}]: ${err.message}`);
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
