import { hostname } from "node:os";
import { TeleportError } from "../core/index";
import {
  DEFAULT_CLOUD_API_URL,
  normalizeCloudApiUrl,
  saveCloudCredential,
  type CloudCredentialRecord,
  type CloudCredentialSummary,
} from "./cloud-credentials";

export const DEVICE_CODE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";
const DEVICE_CODE_PATH = "/v1/device/code";
const DEVICE_TOKEN_PATH = "/v1/device/token";
const TRANSIENT_STATUSES = new Set([429, 502, 503, 504]);

export type CloudFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface DeviceAuthorization {
  readonly device_code: string;
  readonly user_code: string;
  readonly verification_uri: string;
  readonly verification_uri_complete?: string;
  readonly expires_in: number;
  readonly interval: number;
}

export interface DeviceLoginPrompt {
  readonly apiUrl: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly verificationUriComplete?: string;
  readonly expiresInSeconds: number;
}

export interface CloudLoginOptions {
  readonly apiUrl?: string;
  readonly deviceName?: string;
  readonly openBrowser?: boolean;
  readonly onPrompt?: (prompt: DeviceLoginPrompt) => void;
  readonly env?: Record<string, string | undefined>;
  readonly fetchFn?: CloudFetch;
  readonly sleepFn?: (ms: number) => Promise<void>;
  readonly nowFn?: () => number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readJsonSafe(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

function parseDeviceAuthorization(raw: unknown): DeviceAuthorization {
  if (!isRecord(raw)) {
    throw new TeleportError("auth_failed", "Cloud device authorization returned an invalid response.");
  }
  const deviceCode = raw["device_code"];
  const userCode = raw["user_code"];
  const verificationUri = raw["verification_uri"];
  const complete = raw["verification_uri_complete"];
  const expiresIn = raw["expires_in"];
  const interval = raw["interval"];

  if (
    typeof deviceCode !== "string" ||
    deviceCode.length === 0 ||
    typeof userCode !== "string" ||
    userCode.length === 0 ||
    typeof verificationUri !== "string" ||
    typeof expiresIn !== "number" ||
    !Number.isFinite(expiresIn) ||
    expiresIn <= 0
  ) {
    throw new TeleportError("auth_failed", "Cloud device authorization response missed required fields.");
  }

  const safeUri = normalizeCloudApiUrl(verificationUri);
  const safeComplete = typeof complete === "string" && complete.length > 0 ? normalizeCloudApiUrl(complete) : undefined;
  const safeInterval = typeof interval === "number" && Number.isFinite(interval) && interval > 0 ? interval : 5;

  return {
    device_code: deviceCode,
    user_code: userCode,
    verification_uri: safeUri,
    ...(safeComplete !== undefined ? { verification_uri_complete: safeComplete } : {}),
    expires_in: Math.trunc(expiresIn),
    interval: Math.trunc(safeInterval),
  };
}

function parseTokenRecord(raw: unknown, nowMs: number): CloudCredentialRecord {
  if (!isRecord(raw)) {
    throw new TeleportError("auth_failed", "Cloud token exchange returned an invalid response.");
  }
  const accessToken = raw["access_token"];
  const tokenType = raw["token_type"];
  if (typeof accessToken !== "string" || accessToken.length === 0 || tokenType !== "Bearer") {
    throw new TeleportError("auth_failed", "Cloud token exchange did not return a Bearer access token.");
  }
  const tokenId = typeof raw["token_id"] === "string" ? raw["token_id"] : undefined;
  const name = typeof raw["name"] === "string" ? raw["name"] : undefined;
  const rawScopes = raw["scopes"];
  const scopes =
    Array.isArray(rawScopes) && rawScopes.every((s): s is string => typeof s === "string") ? rawScopes : undefined;
  const expiresIn = raw["expires_in"];
  const expiresAt =
    typeof expiresIn === "number" && Number.isFinite(expiresIn) && expiresIn > 0
      ? new Date(nowMs + expiresIn * 1000).toISOString()
      : undefined;

  return {
    access_token: accessToken,
    saved_at: new Date(nowMs).toISOString(),
    ...(tokenId !== undefined ? { token_id: tokenId } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(scopes !== undefined ? { scopes } : {}),
    ...(expiresAt !== undefined ? { expires_at: expiresAt } : {}),
  };
}

export async function startDeviceAuthorization(
  apiUrl: string,
  deviceName: string,
  fetchFn: CloudFetch = fetch,
): Promise<DeviceAuthorization> {
  const base = normalizeCloudApiUrl(apiUrl);
  let res: Response;
  try {
    res = await fetchFn(`${base}${DEVICE_CODE_PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ device: deviceName }),
      redirect: "manual",
    });
  } catch {
    throw new TeleportError("transport_error", `Unable to reach ${base}${DEVICE_CODE_PATH}.`, { remoteUrl: base });
  }
  if (res.status >= 300 && res.status < 400) {
    throw new TeleportError("auth_failed", "Refused unexpected redirect during device login.", {
      remoteUrl: base,
      statusCode: res.status,
    });
  }
  const body = await readJsonSafe(res);
  if (!res.ok) {
    const code = isRecord(body) && typeof body["code"] === "string" ? body["code"] : `http_${res.status}`;
    throw new TeleportError("auth_failed", `Device authorization start failed (${code}).`, {
      remoteUrl: base,
      statusCode: res.status,
      reason: code,
    });
  }
  return parseDeviceAuthorization(body);
}

export async function pollDeviceToken(
  apiUrl: string,
  deviceCode: string,
  options: {
    readonly intervalSeconds: number;
    readonly expiresInSeconds: number;
    readonly fetchFn?: CloudFetch;
    readonly sleepFn?: (ms: number) => Promise<void>;
    readonly nowFn?: () => number;
  },
): Promise<CloudCredentialRecord> {
  const base = normalizeCloudApiUrl(apiUrl);
  const fetchFn = options.fetchFn ?? fetch;
  const sleepFn = options.sleepFn ?? ((ms) => Bun.sleep(ms));
  const nowFn = options.nowFn ?? Date.now;
  const deadline = nowFn() + options.expiresInSeconds * 1000;
  let intervalSec = Math.max(1, options.intervalSeconds);

  while (nowFn() < deadline) {
    const remainingMs = deadline - nowFn();
    await sleepFn(Math.min(intervalSec * 1000, Math.max(1, remainingMs)));
    if (nowFn() >= deadline) break;

    let res: Response;
    try {
      res = await fetchFn(`${base}${DEVICE_TOKEN_PATH}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ grant_type: DEVICE_CODE_GRANT_TYPE, device_code: deviceCode }),
        redirect: "manual",
      });
    } catch {
      continue;
    }

    if (res.status >= 300 && res.status < 400) {
      throw new TeleportError("auth_failed", "Refused unexpected redirect while polling device login.", {
        remoteUrl: base,
        statusCode: res.status,
      });
    }

    const body = await readJsonSafe(res);
    if (res.status === 200) {
      return parseTokenRecord(body, nowFn());
    }
    if (TRANSIENT_STATUSES.has(res.status)) {
      continue;
    }
    if (res.status === 400 && isRecord(body) && typeof body["error"] === "string") {
      const oauthError = body["error"];
      if (oauthError === "authorization_pending") continue;
      if (oauthError === "slow_down") {
        const next = body["interval"];
        intervalSec = typeof next === "number" && Number.isFinite(next) && next > intervalSec ? next : intervalSec + 5;
        continue;
      }
      if (oauthError === "access_denied") {
        throw new TeleportError("auth_failed", "Device login was denied.", { remoteUrl: base, reason: oauthError });
      }
      throw new TeleportError("auth_failed", `Device login failed (${oauthError}). Run 'teleport login' again.`, {
        remoteUrl: base,
        reason: oauthError,
      });
    }
    throw new TeleportError("auth_failed", `Unexpected response while polling device login (HTTP ${res.status}).`, {
      remoteUrl: base,
      statusCode: res.status,
    });
  }

  throw new TeleportError("auth_failed", "Device login timed out before approval. Run 'teleport login' again.", {
    remoteUrl: base,
    reason: "expired_token",
  });
}

function tryOpenBrowser(url: string): void {
  const opener = process.platform === "darwin" ? "open" : process.platform === "linux" ? "xdg-open" : null;
  if (opener === null) return;
  try {
    Bun.spawn([opener, url], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  } catch {
    // Best-effort browser open; the URL is always printed via onPrompt.
  }
}

export async function loginToCloud(options: CloudLoginOptions = {}): Promise<CloudCredentialSummary> {
  const env = options.env ?? process.env;
  const apiUrl = normalizeCloudApiUrl(options.apiUrl ?? env["TELEPORT_CLOUD_URL"] ?? DEFAULT_CLOUD_API_URL);
  const deviceName = options.deviceName?.trim() || `${hostname()} (opencode-teleport)`;
  const auth = await startDeviceAuthorization(apiUrl, deviceName, options.fetchFn);

  options.onPrompt?.({
    apiUrl,
    userCode: auth.user_code,
    verificationUri: auth.verification_uri,
    ...(auth.verification_uri_complete !== undefined
      ? { verificationUriComplete: auth.verification_uri_complete }
      : {}),
    expiresInSeconds: auth.expires_in,
  });

  if (options.openBrowser === true) {
    tryOpenBrowser(auth.verification_uri_complete ?? auth.verification_uri);
  }

  const record = await pollDeviceToken(apiUrl, auth.device_code, {
    intervalSeconds: auth.interval,
    expiresInSeconds: auth.expires_in,
    ...(options.fetchFn !== undefined ? { fetchFn: options.fetchFn } : {}),
    ...(options.sleepFn !== undefined ? { sleepFn: options.sleepFn } : {}),
    ...(options.nowFn !== undefined ? { nowFn: options.nowFn } : {}),
  });

  return saveCloudCredential(apiUrl, record, env);
}
