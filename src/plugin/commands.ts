import { TeleportError, toSafeErrorSummary } from "../core/index";
import { teleportPull, teleportPush, teleportStatus } from "../engine/index";
import type { TransportKind } from "../transport/index";

export interface TeleportPluginOptions {
  readonly localServerUrl?: string;
  readonly localServerPassword?: string;
  readonly defaultRemoteUrl?: string;
  readonly defaultRemotePassword?: string;
  readonly defaultRemoteDir?: string;
  readonly defaultRemoteSsh?: string;
  readonly defaultTransport?: TransportKind;
  readonly maxUntrackedBytes?: number;
  readonly enforcePromptLeaseGuard?: boolean;
}

export function parsePluginOptions(raw: Record<string, unknown>): TeleportPluginOptions {
  const localServerUrl = typeof raw["localServerUrl"] === "string" ? raw["localServerUrl"] : undefined;
  const localServerPassword = typeof raw["localServerPassword"] === "string" ? raw["localServerPassword"] : undefined;
  const defaultRemoteUrl = typeof raw["defaultRemoteUrl"] === "string" ? raw["defaultRemoteUrl"] : undefined;
  const defaultRemotePassword =
    typeof raw["defaultRemotePassword"] === "string" ? raw["defaultRemotePassword"] : undefined;
  const defaultRemoteDir = typeof raw["defaultRemoteDir"] === "string" ? raw["defaultRemoteDir"] : undefined;
  const defaultRemoteSsh = typeof raw["defaultRemoteSsh"] === "string" ? raw["defaultRemoteSsh"] : undefined;
  const maxUntrackedBytes =
    typeof raw["maxUntrackedBytes"] === "number" && Number.isFinite(raw["maxUntrackedBytes"])
      ? raw["maxUntrackedBytes"]
      : undefined;
  const transportRaw = typeof raw["defaultTransport"] === "string" ? raw["defaultTransport"] : undefined;
  const defaultTransport: TransportKind | undefined =
    transportRaw === "local" || transportRaw === "rpc" || transportRaw === "ssh" ? transportRaw : undefined;

  return {
    ...(localServerUrl !== undefined ? { localServerUrl } : {}),
    ...(localServerPassword !== undefined ? { localServerPassword } : {}),
    ...(defaultRemoteUrl !== undefined ? { defaultRemoteUrl } : {}),
    ...(defaultRemotePassword !== undefined ? { defaultRemotePassword } : {}),
    ...(defaultRemoteDir !== undefined ? { defaultRemoteDir } : {}),
    ...(defaultRemoteSsh !== undefined ? { defaultRemoteSsh } : {}),
    ...(defaultTransport !== undefined ? { defaultTransport } : {}),
    ...(maxUntrackedBytes !== undefined ? { maxUntrackedBytes } : {}),
    ...(typeof raw["enforcePromptLeaseGuard"] === "boolean"
      ? { enforcePromptLeaseGuard: raw["enforcePromptLeaseGuard"] }
      : {}),
  };
}

function splitTokens(text: string): string[] {
  const matches = text.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
  return matches.map((t) => t.replace(/^["']|["']$/g, ""));
}

interface ParsedSlashArgs {
  readonly action: "push" | "pull" | "status";
  readonly remoteUrl?: string;
  readonly remoteDir?: string;
  readonly sshHost?: string;
  readonly transport?: TransportKind;
  readonly force: boolean;
}

export function parseSlashTeleportArgs(text: string): ParsedSlashArgs {
  const tokens = splitTokens(text.trim());
  const first = (tokens[0] ?? "status").toLowerCase();
  const action: "push" | "pull" | "status" =
    first === "push" || first === "cloud"
      ? "push"
      : first === "pull" || first === "local"
        ? "pull"
        : first === "status"
          ? "status"
          : (() => {
              throw new TeleportError(
                "invalid_arguments",
                `Unknown /teleport subcommand '${first}'. Use: /teleport push|pull|cloud|local|status.`,
              );
            })();

  let remoteUrl: string | undefined;
  let remoteDir: string | undefined;
  let sshHost: string | undefined;
  let transport: TransportKind | undefined;
  let force = false;

  for (let i = 1; i < tokens.length; i++) {
    const arg = tokens[i]!;
    if (arg === "--force") {
      force = true;
    } else if (arg === "--remote" && tokens[i + 1] !== undefined) {
      remoteUrl = tokens[++i];
    } else if (arg === "--remote-dir" && tokens[i + 1] !== undefined) {
      remoteDir = tokens[++i];
    } else if (arg === "--ssh" && tokens[i + 1] !== undefined) {
      sshHost = tokens[++i];
    } else if (arg === "--transport" && tokens[i + 1] !== undefined) {
      const t = tokens[++i];
      if (t === "local" || t === "rpc" || t === "ssh") transport = t;
    }
  }

  return {
    action,
    force,
    ...(remoteUrl !== undefined ? { remoteUrl } : {}),
    ...(remoteDir !== undefined ? { remoteDir } : {}),
    ...(sshHost !== undefined ? { sshHost } : {}),
    ...(transport !== undefined ? { transport } : {}),
  };
}

export async function executeSlashTeleport(input: {
  readonly sessionId: string;
  readonly directory: string;
  readonly text: string;
  readonly options: TeleportPluginOptions;
}): Promise<string> {
  try {
    const parsed = parseSlashTeleportArgs(input.text);
    const localUrl = input.options.localServerUrl ?? process.env["OPENCODE_SERVER_URL"];
    const localPassword = input.options.localServerPassword ?? process.env["OPENCODE_SERVER_PASSWORD"];

    if (parsed.action === "status") {
      const status = await teleportStatus({ localDir: input.directory, sessionId: input.sessionId });
      const leaseState = status.sessionLease?.state ?? "local_active";
      const remoteHint = status.sessionLease?.remote ? ` -> ${status.sessionLease.remote.url}` : "";
      return `Teleport status: branch=${status.branch} head=${status.headSha.slice(0, 8)} dirty=${status.dirtyCount} lease=${leaseState}${remoteHint}`;
    }

    if (localUrl === undefined) {
      throw new TeleportError(
        "config_missing",
        "Set plugin option localServerUrl or env OPENCODE_SERVER_URL to run /teleport push|pull inside the server.",
      );
    }

    const remoteUrl = parsed.remoteUrl ?? input.options.defaultRemoteUrl ?? process.env["TELEPORT_REMOTE_URL"];
    const remoteDir = parsed.remoteDir ?? input.options.defaultRemoteDir ?? process.env["TELEPORT_REMOTE_DIR"];
    const remotePassword = input.options.defaultRemotePassword ?? process.env["TELEPORT_REMOTE_PASSWORD"];
    const sshHost = parsed.sshHost ?? input.options.defaultRemoteSsh ?? process.env["TELEPORT_SSH"];
    const transport: TransportKind =
      parsed.transport ?? input.options.defaultTransport ?? (sshHost !== undefined ? "ssh" : "rpc");

    if (parsed.action === "push") {
      if (remoteUrl === undefined || remoteDir === undefined) {
        throw new TeleportError(
          "config_missing",
          "Pass --remote <url> --remote-dir <path> (or configure defaultRemoteUrl/defaultRemoteDir).",
        );
      }
      const res = await teleportPush({
        sessionId: input.sessionId,
        localDir: input.directory,
        localServer: {
          url: localUrl,
          ...(localPassword !== undefined ? { password: localPassword } : {}),
        },
        remote: {
          url: remoteUrl,
          directory: remoteDir,
          transport,
          ...(remotePassword !== undefined ? { password: remotePassword } : {}),
          ...(sshHost !== undefined ? { sshHost } : {}),
        },
        force: parsed.force,
        ...(input.options.maxUntrackedBytes !== undefined
          ? { limits: { maxUntrackedTotalBytes: input.options.maxUntrackedBytes } }
          : {}),
      });
      return `Teleported ${res.sessionId} -> ${res.remoteUrl} (lease ${res.leaseId}). Attach with: ${res.attachCommand.join(" ")}`;
    }

    const res = await teleportPull({
      sessionId: input.sessionId,
      localDir: input.directory,
      localServer: {
        url: localUrl,
        ...(localPassword !== undefined ? { password: localPassword } : {}),
      },
      ...(remoteUrl !== undefined || remoteDir !== undefined
        ? {
            remote: {
              ...(remoteUrl !== undefined ? { url: remoteUrl } : {}),
              ...(remoteDir !== undefined ? { directory: remoteDir } : {}),
              transport,
              ...(remotePassword !== undefined ? { password: remotePassword } : {}),
              ...(sshHost !== undefined ? { sshHost } : {}),
            },
          }
        : {}),
      force: parsed.force,
      ...(input.options.maxUntrackedBytes !== undefined
        ? { limits: { maxUntrackedTotalBytes: input.options.maxUntrackedBytes } }
        : {}),
    });
    return `Pulled ${res.sessionId} back locally: branch=${res.branch} head=${res.headSha.slice(0, 8)} messages=${res.messageCount}.`;
  } catch (err) {
    const safe = toSafeErrorSummary(err);
    return `Teleport failed [${safe.code}]: ${safe.message}`;
  }
}
