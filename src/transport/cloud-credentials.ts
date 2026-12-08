import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { TeleportError } from "../core/index";

export const DEFAULT_CLOUD_API_URL = "https://api.sibylline.group";
const CREDENTIALS_VERSION = 1 as const;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export interface CloudCredentialRecord {
  readonly access_token: string;
  readonly token_id?: string;
  readonly name?: string;
  readonly scopes?: readonly string[];
  readonly expires_at?: string;
  readonly saved_at: string;
}

export interface CloudCredentialSummary {
  readonly apiUrl: string;
  readonly tokenId?: string;
  readonly name?: string;
  readonly scopes?: readonly string[];
  readonly expiresAt?: string;
  readonly savedAt?: string;
  readonly source: "file" | "env";
}

interface CloudCredentialsDocument {
  readonly version: typeof CREDENTIALS_VERSION;
  readonly hosts: Record<string, CloudCredentialRecord>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeCloudApiUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new TeleportError("invalid_arguments", `Invalid cloud URL: ${rawUrl}`);
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new TeleportError("invalid_arguments", "Cloud URL must not contain embedded credentials.");
  }
  const isHttps = parsed.protocol === "https:";
  const isLoopbackHttp = parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (!isHttps && !isLoopbackHttp) {
    throw new TeleportError(
      "invalid_arguments",
      `Cloud URL must use https:// (or http:// on loopback only): ${parsed.protocol}//${parsed.host}`,
    );
  }
  return parsed.toString().replace(/\/+$/, "");
}

export function resolveCredentialsPath(env: Record<string, string | undefined> = process.env): string {
  const override = env["TELEPORT_CREDENTIALS_PATH"]?.trim();
  if (override !== undefined && override.length > 0) return override;
  const xdg = env["XDG_CONFIG_HOME"]?.trim();
  const baseDir = xdg !== undefined && xdg.length > 0 ? xdg : join(homedir(), ".config");
  return join(baseDir, "opencode-teleport", "credentials.json");
}

function parseCredentialRecord(raw: unknown): CloudCredentialRecord | null {
  if (!isRecord(raw)) return null;
  const accessToken = raw["access_token"];
  const savedAt = raw["saved_at"];
  if (typeof accessToken !== "string" || accessToken.length === 0 || typeof savedAt !== "string") {
    return null;
  }
  const tokenId = typeof raw["token_id"] === "string" ? raw["token_id"] : undefined;
  const name = typeof raw["name"] === "string" ? raw["name"] : undefined;
  const expiresAt = typeof raw["expires_at"] === "string" ? raw["expires_at"] : undefined;
  const rawScopes = raw["scopes"];
  const scopes =
    Array.isArray(rawScopes) && rawScopes.every((s): s is string => typeof s === "string") ? rawScopes : undefined;
  return {
    access_token: accessToken,
    saved_at: savedAt,
    ...(tokenId !== undefined ? { token_id: tokenId } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(scopes !== undefined ? { scopes } : {}),
    ...(expiresAt !== undefined ? { expires_at: expiresAt } : {}),
  };
}

function readCredentialStore(filePath: string): CloudCredentialsDocument {
  if (!existsSync(filePath)) return { version: CREDENTIALS_VERSION, hosts: {} };
  if (process.platform !== "win32") {
    const mode = statSync(filePath).mode & 0o777;
    if ((mode & 0o077) !== 0) {
      throw new TeleportError(
        "auth_required",
        `Credentials file ${filePath} has overly broad permissions (${mode.toString(8)}). Fix with: chmod 600 ${filePath}`,
        { path: filePath, reason: "unsafe_permissions" },
      );
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    throw new TeleportError("auth_required", `Corrupt credentials file at ${filePath}. Run 'teleport login' again.`, {
      path: filePath,
      reason: "corrupt_credentials",
    });
  }
  if (!isRecord(parsed) || parsed["version"] !== CREDENTIALS_VERSION || !isRecord(parsed["hosts"])) {
    throw new TeleportError("auth_required", `Unsupported credentials format at ${filePath}. Run 'teleport login'.`, {
      path: filePath,
      reason: "invalid_credentials_format",
    });
  }
  const hosts: Record<string, CloudCredentialRecord> = {};
  for (const [hostKey, value] of Object.entries(parsed["hosts"])) {
    const rec = parseCredentialRecord(value);
    if (rec !== null) hosts[hostKey] = rec;
  }
  return { version: CREDENTIALS_VERSION, hosts };
}

function writeCredentialStoreAtomic(filePath: string, doc: CloudCredentialsDocument): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = join(dir, `.credentials.tmp.${process.pid}.${randomUUID()}`);
  const payload = `${JSON.stringify(doc, null, 2)}\n`;
  const fd = openSync(tmpPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  try {
    writeSync(fd, payload, undefined, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmpPath, filePath);
}

export function saveCloudCredential(
  apiUrl: string,
  record: CloudCredentialRecord,
  env: Record<string, string | undefined> = process.env,
): CloudCredentialSummary {
  const normalized = normalizeCloudApiUrl(apiUrl);
  const origin = new URL(normalized).origin;
  const filePath = resolveCredentialsPath(env);
  let doc: CloudCredentialsDocument;
  try {
    doc = readCredentialStore(filePath);
  } catch {
    doc = { version: CREDENTIALS_VERSION, hosts: {} };
  }
  const nextDoc: CloudCredentialsDocument = {
    version: CREDENTIALS_VERSION,
    hosts: { ...doc.hosts, [origin]: record },
  };
  writeCredentialStoreAtomic(filePath, nextDoc);
  return {
    apiUrl: normalized,
    ...(record.token_id !== undefined ? { tokenId: record.token_id } : {}),
    ...(record.name !== undefined ? { name: record.name } : {}),
    ...(record.scopes !== undefined ? { scopes: record.scopes } : {}),
    ...(record.expires_at !== undefined ? { expiresAt: record.expires_at } : {}),
    savedAt: record.saved_at,
    source: "file",
  };
}

export function deleteCloudCredential(
  apiUrl: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const origin = new URL(normalizeCloudApiUrl(apiUrl)).origin;
  const filePath = resolveCredentialsPath(env);
  if (!existsSync(filePath)) return false;
  const doc = readCredentialStore(filePath);
  if (!(origin in doc.hosts)) return false;
  const remaining: Record<string, CloudCredentialRecord> = {};
  for (const [k, v] of Object.entries(doc.hosts)) {
    if (k !== origin) remaining[k] = v;
  }
  writeCredentialStoreAtomic(filePath, { version: CREDENTIALS_VERSION, hosts: remaining });
  return true;
}

export function resolveCloudToken(
  apiUrl: string,
  env: Record<string, string | undefined> = process.env,
  nowMs: number = Date.now(),
): string {
  const normalized = normalizeCloudApiUrl(apiUrl);
  const origin = new URL(normalized).origin;
  const envBearer = env["TELEPORT_CLOUD_TOKEN"]?.trim();
  if (envBearer !== undefined && envBearer.length > 0) {
    const envUrl = env["TELEPORT_CLOUD_URL"]?.trim();
    if (envUrl !== undefined && envUrl.length > 0) {
      const boundOrigin = new URL(normalizeCloudApiUrl(envUrl)).origin;
      if (boundOrigin !== origin) {
        throw new TeleportError(
          "auth_origin_mismatch",
          `Refused sending TELEPORT_CLOUD_TOKEN bound to ${boundOrigin} to ${origin}.`,
          { remoteUrl: origin },
        );
      }
    }
    return envBearer;
  }

  const filePath = resolveCredentialsPath(env);
  const doc = readCredentialStore(filePath);
  const record = doc.hosts[origin];
  if (record === undefined) {
    throw new TeleportError("auth_required", `Not signed in to ${origin}. Run 'teleport login' first.`, {
      remoteUrl: origin,
    });
  }
  if (record.expires_at !== undefined) {
    const expMs = Date.parse(record.expires_at);
    if (!Number.isNaN(expMs) && expMs <= nowMs) {
      throw new TeleportError("auth_required", `Saved credential for ${origin} expired. Run 'teleport login'.`, {
        remoteUrl: origin,
        reason: "credential_expired",
      });
    }
  }
  return record.access_token;
}

export function readCloudCredentialSummary(
  apiUrl: string,
  env: Record<string, string | undefined> = process.env,
): CloudCredentialSummary | null {
  const normalized = normalizeCloudApiUrl(apiUrl);
  const origin = new URL(normalized).origin;
  const envBearer = env["TELEPORT_CLOUD_TOKEN"]?.trim();
  if (envBearer !== undefined && envBearer.length > 0) {
    return { apiUrl: normalized, source: "env" };
  }
  const filePath = resolveCredentialsPath(env);
  if (!existsSync(filePath)) return null;
  const record = readCredentialStore(filePath).hosts[origin];
  if (record === undefined) return null;
  return {
    apiUrl: normalized,
    ...(record.token_id !== undefined ? { tokenId: record.token_id } : {}),
    ...(record.name !== undefined ? { name: record.name } : {}),
    ...(record.scopes !== undefined ? { scopes: record.scopes } : {}),
    ...(record.expires_at !== undefined ? { expiresAt: record.expires_at } : {}),
    savedAt: record.saved_at,
    source: "file",
  };
}

export function buildBearerHeaders(
  expectedApiUrl: string,
  requestUrl: string,
  bearerValue: string,
  extra?: Record<string, string>,
): Record<string, string> {
  const expectedOrigin = new URL(normalizeCloudApiUrl(expectedApiUrl)).origin;
  const targetOrigin = new URL(requestUrl).origin;
  if (expectedOrigin !== targetOrigin) {
    throw new TeleportError(
      "auth_origin_mismatch",
      `Refused sending cloud credentials bound to ${expectedOrigin} to ${targetOrigin}.`,
      { remoteUrl: targetOrigin },
    );
  }
  return {
    Accept: "application/json",
    Authorization: `Bearer ${bearerValue}`,
    ...extra,
  };
}
