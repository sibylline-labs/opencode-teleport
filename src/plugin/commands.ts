import { isRunId, TeleportError } from "../core/index";
import { discoverLocalOpenCodeServer, type OpenCodeServerConfig } from "../opencode/index";
import type { TransportKind } from "../transport/index";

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
    transportRaw === "local" || transportRaw === "rpc" || transportRaw === "ssh" || transportRaw === "cloud"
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

export const SLASH_USAGE = "/teleport [cloud|<rex-host>|local|push|pull|attach|offload|login|status]";

const SLASH_ACTIONS: ReadonlyMap<string, SlashTeleportAction> = new Map([
  ["push", "push"],
  ["cloud", "push"],
  ["pull", "pull"],
  ["local", "pull"],
  ["attach", "attach"],
  ["offload", "offload"],
  ["login", "login"],
  ["status", "status"],
]);

export interface ParsedSlashArgs {
  readonly action: SlashTeleportAction;
  readonly invokedAs?: "cloud" | "local";
  readonly runId?: string;
  readonly remoteUrl?: string;
  readonly remoteDir?: string;
  readonly cloudUrl?: string;
  readonly sshHost?: string;
  readonly rexHost?: string;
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
  const verb = SLASH_ACTIONS.get(first);
  if (verb === undefined && first.startsWith("-")) {
    throw new TeleportError("invalid_arguments", `Unknown /teleport subcommand '${first}'. Use: ${SLASH_USAGE}.`);
  }
  // Any other first word names a Rex host, which is looked up before anything is sent to it.
  const action = verb ?? "push";
  let rexHost = verb === undefined ? tokens[0] : undefined;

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
    } else if ((arg === "--to" || arg === "--rex-host") && tokens[i + 1] !== undefined) {
      rexHost = tokens[++i];
    } else if (arg === "--transport" && tokens[i + 1] !== undefined) {
      const t = tokens[++i];
      if (t === "local" || t === "rpc" || t === "ssh" || t === "cloud") transport = t;
    } else if ((action === "pull" || action === "attach") && !arg.startsWith("-") && runId === undefined && isRunId(arg)) {
      runId = arg;
    }
  }

  if (rexHost !== undefined) {
    if (action !== "push" && action !== "offload") {
      throw new TeleportError("invalid_arguments", "--to works with push and offload. Pull and attach use the host the session went to.");
    }
    if (invokedAs === "cloud" || [remoteUrl, cloudUrl, sshHost, transport].some((v) => v !== undefined)) {
      throw new TeleportError("invalid_arguments", `Rex host '${rexHost}' cannot be combined with another destination.`);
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
    ...(rexHost !== undefined ? { rexHost } : {}),
    ...(transport !== undefined ? { transport } : {}),
  };
}
