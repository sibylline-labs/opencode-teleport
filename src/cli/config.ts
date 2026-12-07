import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { TeleportError } from "../core/index";
import type { OpenCodeServerConfig } from "../opencode/index";
import type { RemoteTarget, TransportKind } from "../transport/index";
import type { ParsedCliArgs } from "./args";

interface FileConfig {
  readonly serverUrl?: string;
  readonly remoteUrl?: string;
  readonly remoteDir?: string;
  readonly sshHost?: string;
  readonly transport?: TransportKind;
  readonly maxUntrackedBytes?: number;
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
  const sshHost = typeof obj["sshHost"] === "string" ? obj["sshHost"] : undefined;
  const t = typeof obj["transport"] === "string" ? obj["transport"] : undefined;
  const transport: TransportKind | undefined = t === "local" || t === "rpc" || t === "ssh" ? t : undefined;
  const maxUntrackedBytes = typeof obj["maxUntrackedBytes"] === "number" ? obj["maxUntrackedBytes"] : undefined;
  return {
    ...(serverUrl !== undefined ? { serverUrl } : {}),
    ...(remoteUrl !== undefined ? { remoteUrl } : {}),
    ...(remoteDir !== undefined ? { remoteDir } : {}),
    ...(sshHost !== undefined ? { sshHost } : {}),
    ...(transport !== undefined ? { transport } : {}),
    ...(maxUntrackedBytes !== undefined ? { maxUntrackedBytes } : {}),
  };
}

export function resolveLocalServerConfig(
  args: ParsedCliArgs,
  localDir: string,
  env: Record<string, string | undefined> = process.env,
): OpenCodeServerConfig {
  const fileCfg = readRepoConfig(localDir);
  const url = args.serverUrl ?? env["OPENCODE_SERVER_URL"] ?? fileCfg.serverUrl;
  if (url === undefined || url.trim().length === 0) {
    throw new TeleportError(
      "config_missing",
      "Local OpenCode server URL is required. Pass --server <url> or set OPENCODE_SERVER_URL.",
    );
  }
  const password = args.password ?? env["OPENCODE_SERVER_PASSWORD"];
  return {
    url,
    ...(password !== undefined && password.length > 0 ? { password } : {}),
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
  const password = args.remotePassword ?? env["TELEPORT_REMOTE_PASSWORD"];
  const envTransport = env["TELEPORT_TRANSPORT"];
  const parsedEnvTransport: TransportKind | undefined =
    envTransport === "local" || envTransport === "rpc" || envTransport === "ssh" ? envTransport : undefined;
  const transport: TransportKind | undefined =
    args.transport ?? parsedEnvTransport ?? fileCfg.transport ?? (sshHost !== undefined ? "ssh" : undefined);

  if (required && (url === undefined || directory === undefined)) {
    throw new TeleportError(
      "config_missing",
      "Remote target requires --remote <url> and --remote-dir <path> (or TELEPORT_REMOTE_URL / TELEPORT_REMOTE_DIR).",
    );
  }

  return {
    ...(url !== undefined ? { url } : {}),
    ...(directory !== undefined ? { directory } : {}),
    ...(password !== undefined && password.length > 0 ? { password } : {}),
    ...(sshHost !== undefined ? { sshHost } : {}),
    ...(transport !== undefined ? { transport } : {}),
  };
}

export function resolveMaxUntrackedBytes(args: ParsedCliArgs, localDir: string): number | undefined {
  return args.maxUntrackedBytes ?? readRepoConfig(localDir).maxUntrackedBytes;
}
