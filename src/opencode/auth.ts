import { TeleportError } from "../core/index";

export interface OpenCodeServerConfig {
  readonly url: string;
  readonly password?: string;
  readonly username?: string;
}

export function normalizeServerUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new TeleportError("invalid_arguments", `Invalid OpenCode server URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new TeleportError("invalid_arguments", `Unsupported server URL protocol: ${parsed.protocol}`);
  }
  return parsed.toString().replace(/\/+$/, "");
}

export function buildOriginBoundHeaders(
  config: OpenCodeServerConfig,
  requestUrl: string,
  extra?: Record<string, string>,
): Record<string, string> {
  const expectedOrigin = new URL(normalizeServerUrl(config.url)).origin;
  const targetOrigin = new URL(requestUrl).origin;
  if (expectedOrigin !== targetOrigin) {
    throw new TeleportError(
      "auth_origin_mismatch",
      `Refused sending credentials configured for ${expectedOrigin} to ${targetOrigin}.`,
      { remoteUrl: targetOrigin },
    );
  }

  const headers: Record<string, string> = { ...extra };
  if (config.password !== undefined && config.password.length > 0) {
    const user = config.username ?? "opencode";
    const encoded = Buffer.from(`${user}:${config.password}`, "utf8").toString("base64");
    headers["Authorization"] = `Basic ${encoded}`;
  }
  return headers;
}
