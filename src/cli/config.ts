import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseRunId, TeleportError } from "../core/index";
import { discoverLocalOpenCodeServer, type OpenCodeServerConfig } from "../opencode/index";
import { DEFAULT_CLOUD_API_URL, normalizeCloudApiUrl, type RemoteTarget, type TransportKind } from "../transport/index";
import type { ParsedCliArgs } from "./args";

interface FileConfig {
  readonly serverUrl?: string;
  readonly remoteUrl?: string;
  readonly remoteDir?: string;
  readonly cloudUrl?: string;
  readonly sshHost?: string;
  readonly rexHost?: string;
  readonly transport?: TransportKind;
  readonly maxUntrackedBytes?: number;
}

function isTransportKind(value: string | undefined): value is TransportKind {
  return value === "local" || value === "rpc" || value === "ssh" || value === "rex" || value === "cloud";
}

function readRepoConfig(localDir: string): FileConfig {
  const path = join(localDir, ".opencode-teleport.json");
  if (!existsSync(path)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new TeleportError("config_missing", `Invalid JSON in ${path}.`, { path });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new TeleportError("config_missing", `Expected JSON object in ${path}.`, { path });
  }
  const obj = parsed as Record<string, unknown>;
  const serverUrl = typeof obj["serverUrl"] === "string" ? obj["serverUrl"] : undefined;
  const remoteUrl = typeof obj["remoteUrl"] === "string" ? obj["remoteUrl"] : undefined;
  const remoteDir = typeof obj["remoteDir"] === "string" ? obj["remoteDir"] : undefined;
  const cloudUrl = typeof obj["cloudUrl"] === "string" ? obj["cloudUrl"] : undefined;
  const sshHost = typeof obj["sshHost"] === "string" ? obj["sshHost"] : undefined;
  const rexHost = typeof obj["rexHost"] === "string" ? obj["rexHost"] : undefined;
  const t = typeof obj["transport"] === "string" ? obj["transport"] : undefined;
  const transport = isTransportKind(t) ? t : undefined;
  const maxUntrackedBytes = typeof obj["maxUntrackedBytes"] === "number" ? obj["maxUntrackedBytes"] : undefined;
  return {
    ...(serverUrl !== undefined ? { serverUrl } : {}),
    ...(remoteUrl !== undefined ? { remoteUrl } : {}),
    ...(remoteDir !== undefined ? { remoteDir } : {}),
    ...(cloudUrl !== undefined ? { cloudUrl } : {}),
    ...(sshHost !== undefined ? { sshHost } : {}),
    ...(rexHost !== undefined ? { rexHost } : {}),
    ...(transport !== undefined ? { transport } : {}),
    ...(maxUntrackedBytes !== undefined ? { maxUntrackedBytes } : {}),
  };
}

export function resolveCloudApiUrl(
  args: Pick<ParsedCliArgs, "cloudUrl">,
  localDir: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const fileCfg = readRepoConfig(localDir);
  const raw = args.cloudUrl ?? env["TELEPORT_CLOUD_URL"] ?? fileCfg.cloudUrl ?? DEFAULT_CLOUD_API_URL;
  return normalizeCloudApiUrl(raw);
}

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value.length > 0 ? value : undefined;
}

export function resolveLocalServerConfig(
  args: Pick<ParsedCliArgs, "serverUrl" | "password">,
  localDir: string,
  env: Record<string, string | undefined> = process.env,
): OpenCodeServerConfig {
  const fileCfg = readRepoConfig(localDir);
  const explicitUrl = args.serverUrl ?? env["OPENCODE_SERVER_URL"] ?? fileCfg.serverUrl;
  const discovered =
    explicitUrl !== undefined && explicitUrl.trim().length > 0 ? null : discoverLocalOpenCodeServer(env);
  const url = explicitUrl !== undefined && explicitUrl.trim().length > 0 ? explicitUrl : discovered?.url;
  if (url === undefined || url.trim().length === 0) {
    throw new TeleportError(
      "config_missing",
      "Local OpenCode server URL is required. Pass --server <url>, set OPENCODE_SERVER_URL, or start 'opencode serve --service'.",
    );
  }
  const password =
    nonEmpty(args.password) ??
    nonEmpty(env["OPENCODE_SERVER_PASSWORD"]) ??
    nonEmpty(env["OPENCODE_PASSWORD"]) ??
    discovered?.password;
  return {
    url,
    ...(password !== undefined ? { password } : {}),
  };
}

export function resolveRemoteTarget(
  args: ParsedCliArgs,
  localDir: string,
  env: Record<string, string | undefined> = process.env,
  required = true,
): Partial<RemoteTarget> {
  const fileCfg = readRepoConfig(localDir);
  const url = args.remoteUrl ?? env["TELEPORT_REMOTE_URL"] ?? fileCfg.remoteUrl;
  const directory = args.remoteDir ?? env["TELEPORT_REMOTE_DIR"] ?? fileCfg.remoteDir;
  const sshHost = args.sshHost ?? env["TELEPORT_SSH"] ?? fileCfg.sshHost;
  if (args.rexHost !== undefined && args.transport !== undefined && args.transport !== "rex") {
    throw new TeleportError("invalid_arguments", `--rex-host cannot be combined with --transport ${args.transport}.`);
  }
  // The default host is only for a push that names no other target: a pull goes back to the host in its lease.
  const otherTarget = args.remoteUrl !== undefined || args.sshHost !== undefined;
  const defaultRexHost = required && !otherTarget ? (nonEmpty(env["TELEPORT_REX_HOST"]) ?? fileCfg.rexHost) : undefined;
  const rexHost = args.rexHost ?? defaultRexHost;
  const password = args.remotePassword ?? env["TELEPORT_REMOTE_PASSWORD"];
  const envTransport = env["TELEPORT_TRANSPORT"];
  const parsedEnvTransport = isTransportKind(envTransport) ? envTransport : undefined;

  const hasExplicitByo =
    args.remoteUrl !== undefined ||
    args.remoteDir !== undefined ||
    args.sshHost !== undefined ||
    args.rexHost !== undefined ||
    (args.transport !== undefined && args.transport !== "cloud") ||
    (url !== undefined && directory !== undefined);

  const cloudRequested =
    args.transport === "cloud" ||
    (args.rexHost === undefined && (parsedEnvTransport === "cloud" || fileCfg.transport === "cloud")) ||
    args.runId !== undefined ||
    args.cloudUrl !== undefined ||
    (args.invokedAs === "cloud" && !hasExplicitByo);

  if (cloudRequested) {
    const cloudApiUrl = resolveCloudApiUrl(args, localDir, env);
    const runId = args.runId !== undefined ? parseRunId(args.runId, "run_id") : undefined;
    return {
      url: cloudApiUrl,
      directory: "",
      transport: "cloud",
      cloudApiUrl,
      ...(runId !== undefined ? { runId } : {}),
    };
  }

  const transport: TransportKind | undefined =
    args.transport ??
    (args.rexHost !== undefined ? "rex" : undefined) ??
    parsedEnvTransport ??
    fileCfg.transport ??
    (rexHost !== undefined ? "rex" : sshHost !== undefined ? "ssh" : undefined);

  if (required && transport !== "rex" && (url === undefined || directory === undefined)) {
    throw new TeleportError(
      "config_missing",
      "Remote target requires --remote <url> and --remote-dir <path> (or --rex-host <label>, or --transport cloud for Sibylline Cloud).",
    );
  }

  if (required && transport === "rex" && directory === undefined) {
    throw new TeleportError("config_missing", "A push over Rex requires --remote-dir <path>, the repository on that host.");
  }

  return {
    ...(url !== undefined ? { url } : {}),
    ...(directory !== undefined ? { directory } : {}),
    ...(password !== undefined && password.length > 0 ? { password } : {}),
    ...(sshHost !== undefined ? { sshHost } : {}),
    ...(rexHost !== undefined && transport === "rex" ? { rexHost } : {}),
    ...(transport !== undefined ? { transport } : {}),
  };
}

export function resolveMaxUntrackedBytes(args: Pick<ParsedCliArgs, "maxUntrackedBytes">, localDir: string): number | undefined {
  return args.maxUntrackedBytes ?? readRepoConfig(localDir).maxUntrackedBytes;
}
