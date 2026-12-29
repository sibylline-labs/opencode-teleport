import { isRunId, parseRunId, TeleportError, toSafeErrorSummary } from "../core/index";
import { teleportPull, teleportPush, teleportStatus } from "../engine/index";
import { discoverLocalOpenCodeServer, type OpenCodeServerConfig } from "../opencode/index";
import { DEFAULT_CLOUD_API_URL, normalizeCloudApiUrl, type TransportKind } from "../transport/index";

export interface TeleportPluginOptions {
  readonly localServerUrl?: string;
  readonly localServerPassword?: string;
  readonly defaultRemoteUrl?: string;
  readonly defaultRemotePassword?: string;
  readonly defaultRemoteDir?: string;
  readonly defaultRemoteSsh?: string;
  readonly defaultCloudUrl?: string;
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
  const defaultCloudUrl = typeof raw["defaultCloudUrl"] === "string" ? raw["defaultCloudUrl"] : undefined;
  const maxUntrackedBytes =
    typeof raw["maxUntrackedBytes"] === "number" && Number.isFinite(raw["maxUntrackedBytes"])
      ? raw["maxUntrackedBytes"]
      : undefined;
  const transportRaw = typeof raw["defaultTransport"] === "string" ? raw["defaultTransport"] : undefined;
  const defaultTransport: TransportKind | undefined =
    transportRaw === "local" || transportRaw === "rpc" || transportRaw === "ssh" || transportRaw === "rex" || transportRaw === "cloud"
      ? transportRaw
      : undefined;

  return {
    ...(localServerUrl !== undefined ? { localServerUrl } : {}),
    ...(localServerPassword !== undefined ? { localServerPassword } : {}),
    ...(defaultRemoteUrl !== undefined ? { defaultRemoteUrl } : {}),
    ...(defaultRemotePassword !== undefined ? { defaultRemotePassword } : {}),
    ...(defaultRemoteDir !== undefined ? { defaultRemoteDir } : {}),
    ...(defaultRemoteSsh !== undefined ? { defaultRemoteSsh } : {}),
    ...(defaultCloudUrl !== undefined ? { defaultCloudUrl } : {}),
    ...(defaultTransport !== undefined ? { defaultTransport } : {}),
    ...(maxUntrackedBytes !== undefined ? { maxUntrackedBytes } : {}),
    ...(typeof raw["enforcePromptLeaseGuard"] === "boolean"
      ? { enforcePromptLeaseGuard: raw["enforcePromptLeaseGuard"] }
      : {}),
  };
}

export function resolvePluginLocalServer(
  options: TeleportPluginOptions,
  env: Record<string, string | undefined> = process.env,
): OpenCodeServerConfig {
  const explicitUrl = options.localServerUrl ?? env["OPENCODE_SERVER_URL"]?.trim();
  const discovered = explicitUrl !== undefined && explicitUrl.length > 0 ? null : discoverLocalOpenCodeServer(env);
  const url = explicitUrl !== undefined && explicitUrl.length > 0 ? explicitUrl : discovered?.url;
  if (url === undefined) {
    throw new TeleportError(
      "config_missing",
      "Could not locate local OpenCode server (checked plugin options, OPENCODE_SERVER_URL, and service.json).",
    );
  }
  const password =
    options.localServerPassword ??
    (env["OPENCODE_SERVER_PASSWORD"] || undefined) ??
    (env["OPENCODE_PASSWORD"] || undefined) ??
    discovered?.password;
  return { url, ...(password !== undefined ? { password } : {}) };
}

function splitTokens(text: string): string[] {
  const matches = text.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
  return matches.map((t) => t.replace(/^["']|["']$/g, ""));
}

export type SlashTeleportAction = "menu" | "push" | "pull" | "attach" | "offload" | "login" | "status";

export interface ParsedSlashArgs {
  readonly action: SlashTeleportAction;
  readonly invokedAs?: "cloud" | "local";
  readonly runId?: string;
  readonly remoteUrl?: string;
  readonly remoteDir?: string;
  readonly cloudUrl?: string;
  readonly sshHost?: string;
  readonly transport?: TransportKind;
  readonly clean: boolean;
  readonly background: boolean;
  readonly pause: boolean;
  readonly all: boolean;
  readonly force: boolean;
}

export function parseSlashTeleportArgs(text: string): ParsedSlashArgs {
  const tokens = splitTokens(text.trim());
  const first = tokens[0]?.toLowerCase();
  if (first === undefined) {
    return { action: "menu", clean: false, background: false, pause: false, all: false, force: false };
  }

  const invokedAs = first === "cloud" ? "cloud" : first === "local" ? "local" : undefined;
  const action: SlashTeleportAction =
    first === "push" || first === "cloud"
      ? "push"
      : first === "pull" || first === "local"
        ? "pull"
        : first === "attach"
          ? "attach"
          : first === "offload"
            ? "offload"
            : first === "login"
              ? "login"
              : first === "status"
                ? "status"
                : (() => {
                    throw new TeleportError(
                      "invalid_arguments",
                      `Unknown /teleport subcommand '${first}'. Use: /teleport [cloud|local|push|pull|attach|offload|login|status].`,
                    );
                  })();

  let runId: string | undefined;
  let remoteUrl: string | undefined;
  let remoteDir: string | undefined;
  let cloudUrl: string | undefined;
  let sshHost: string | undefined;
  let transport: TransportKind | undefined;
  let clean = false;
  let background = false;
  let pause = false;
  let all = false;
  let force = false;

  for (let i = 1; i < tokens.length; i++) {
    const arg = tokens[i]!;
    if (arg === "--force") {
      force = true;
    } else if (arg === "--clean" || arg === "--session-only") {
      clean = true;
    } else if (arg === "--bg" || arg === "--detach" || arg === "--no-attach") {
      background = true;
    } else if (arg === "--pause" || arg === "--no-resume") {
      pause = true;
    } else if (arg === "--all" || arg === "--all-active") {
      all = true;
    } else if (arg === "--run" && tokens[i + 1] !== undefined) {
      runId = tokens[++i];
    } else if (arg === "--remote" && tokens[i + 1] !== undefined) {
      remoteUrl = tokens[++i];
    } else if (arg === "--remote-dir" && tokens[i + 1] !== undefined) {
      remoteDir = tokens[++i];
    } else if ((arg === "--url" || arg === "--cloud-url") && tokens[i + 1] !== undefined) {
      cloudUrl = tokens[++i];
    } else if (arg === "--ssh" && tokens[i + 1] !== undefined) {
      sshHost = tokens[++i];
    } else if (arg === "--transport" && tokens[i + 1] !== undefined) {
      const t = tokens[++i];
      if (t === "local" || t === "rpc" || t === "ssh" || t === "cloud") transport = t;
    } else if ((action === "pull" || action === "attach") && !arg.startsWith("-") && runId === undefined && isRunId(arg)) {
      runId = arg;
    }
  }

  return {
    action,
    ...(invokedAs !== undefined ? { invokedAs } : {}),
    clean,
    background,
    pause,
    all,
    force,
    ...(runId !== undefined ? { runId } : {}),
    ...(remoteUrl !== undefined ? { remoteUrl } : {}),
    ...(remoteDir !== undefined ? { remoteDir } : {}),
    ...(cloudUrl !== undefined ? { cloudUrl } : {}),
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
    if (parsed.action === "status" || parsed.action === "menu") {
      const status = await teleportStatus({ localDir: input.directory, sessionId: input.sessionId });
      const leaseState = status.sessionLease?.state ?? "local_active";
      const remoteHint = status.sessionLease?.remote ? ` -> ${status.sessionLease.remote.url}` : "";
      const runHint = status.sessionLease?.remote?.runId ? ` run=${status.sessionLease.remote.runId}` : "";
      return `Teleport status: branch=${status.branch} head=${status.headSha.slice(0, 8)} dirty=${status.dirtyCount} lease=${leaseState}${remoteHint}${runHint}`;
    }

    const localServer = resolvePluginLocalServer(input.options);
    const remoteUrl = parsed.remoteUrl ?? input.options.defaultRemoteUrl ?? process.env["TELEPORT_REMOTE_URL"];
    const remoteDir = parsed.remoteDir ?? input.options.defaultRemoteDir ?? process.env["TELEPORT_REMOTE_DIR"];
    const remotePassword = input.options.defaultRemotePassword ?? process.env["TELEPORT_REMOTE_PASSWORD"];
    const sshHost = parsed.sshHost ?? input.options.defaultRemoteSsh ?? process.env["TELEPORT_SSH"];
    const cloudApiUrl = normalizeCloudApiUrl(
      parsed.cloudUrl ?? input.options.defaultCloudUrl ?? process.env["TELEPORT_CLOUD_URL"] ?? DEFAULT_CLOUD_API_URL,
    );
    const hasByo =
      parsed.remoteUrl !== undefined ||
      parsed.remoteDir !== undefined ||
      parsed.sshHost !== undefined ||
      (remoteUrl !== undefined && remoteDir !== undefined);
    const isCloud =
      parsed.transport === "cloud" ||
      parsed.runId !== undefined ||
      parsed.cloudUrl !== undefined ||
      input.options.defaultTransport === "cloud" ||
      (parsed.invokedAs === "cloud" && !hasByo);
    const transport: TransportKind = isCloud
      ? "cloud"
      : (parsed.transport ?? input.options.defaultTransport ?? (sshHost !== undefined ? "ssh" : "rpc"));

    if (parsed.action === "push") {
      if (!isCloud && (remoteUrl === undefined || remoteDir === undefined)) {
        throw new TeleportError(
          "config_missing",
          "Pass --remote <url> --remote-dir <path> (or run /teleport cloud for Sibylline Cloud).",
        );
      }
      const res = await teleportPush({
        sessionId: input.sessionId,
        localDir: input.directory,
        localServer,
        remote: isCloud
          ? { url: cloudApiUrl, directory: "", transport: "cloud", cloudApiUrl }
          : {
              url: remoteUrl!,
              directory: remoteDir!,
              transport,
              ...(remotePassword !== undefined ? { password: remotePassword } : {}),
              ...(sshHost !== undefined ? { sshHost } : {}),
            },
        clean: parsed.clean,
        resume: !parsed.pause,
        force: parsed.force,
        ...(input.options.maxUntrackedBytes !== undefined
          ? { limits: { maxUntrackedTotalBytes: input.options.maxUntrackedBytes } }
          : {}),
      });
      const runInfo = res.runId !== undefined ? ` run=${res.runId}` : "";
      return `Teleported ${res.sessionId} -> ${res.remoteUrl}${runInfo} (lease ${res.leaseId}). Attach with: ${res.attachCommand.join(" ")}`;
    }

    const res = await teleportPull({
      sessionId: input.sessionId,
      ...(parsed.runId !== undefined ? { runId: parsed.runId } : {}),
      localDir: input.directory,
      localServer,
      ...(isCloud
        ? {
            remote: {
              url: cloudApiUrl,
              directory: "",
              transport: "cloud" as const,
              cloudApiUrl,
              ...(parsed.runId !== undefined ? { runId: parseRunId(parsed.runId, "run_id") } : {}),
            },
          }
        : remoteUrl !== undefined || remoteDir !== undefined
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
      clean: parsed.clean,
      resume: !parsed.pause,
      force: parsed.force,
      ...(input.options.maxUntrackedBytes !== undefined
        ? { limits: { maxUntrackedTotalBytes: input.options.maxUntrackedBytes } }
        : {}),
    });
    const resumeSuffix = res.resumed ? " (resumed)" : "";
    return `Pulled ${res.sessionId} back locally: branch=${res.branch} head=${res.headSha.slice(0, 8)} messages=${res.messageCount}${resumeSuffix}.`;
  } catch (err) {
    const safe = toSafeErrorSummary(err);
    return `Teleport failed [${safe.code}]: ${safe.message}`;
  }
}
