import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { OpenCodeServerConfig } from "./auth";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
}

function normalizeLoopbackUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return null;
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

/** Resolves OpenCode V2's shared background service registration path (`service.json`), or `null` in an empty env. */
export function resolveOpenCodeServiceFilePath(
  env: Record<string, string | undefined> = process.env,
): string | null {
  const override = env["OPENCODE_SERVICE_FILE"]?.trim();
  if (override !== undefined && override.length > 0) return override;
  const xdgState = env["XDG_STATE_HOME"]?.trim();
  if (xdgState !== undefined && xdgState.length > 0) {
    return join(xdgState, "opencode", "service.json");
  }
  const home = env["HOME"]?.trim() || env["USERPROFILE"]?.trim();
  if (home === undefined || home.length === 0) return null;
  return join(home, ".local", "state", "opencode", "service.json");
}

/**
 * Discovers the live local OpenCode V2 background service (`opencode serve --service`)
 * from `$XDG_STATE_HOME/opencode/service.json` (default `~/.local/state/opencode/service.json`).
 * Returns `null` when absent, unreadable, stale (dead PID), or non-loopback.
 */
export function discoverLocalOpenCodeServer(
  env: Record<string, string | undefined> = process.env,
): OpenCodeServerConfig | null {
  const filePath = resolveOpenCodeServiceFilePath(env);
  if (filePath === null || !existsSync(filePath)) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;

  const rawUrl = parsed["url"];
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) return null;
  const url = normalizeLoopbackUrl(rawUrl.trim());
  if (url === null) return null;

  const pid = parsed["pid"];
  if (typeof pid === "number" && !isProcessAlive(pid)) {
    return null;
  }

  const rawPassword = parsed["password"];
  const password = typeof rawPassword === "string" && rawPassword.length > 0 ? rawPassword : undefined;
  return {
    url,
    ...(password !== undefined ? { password } : {}),
  };
}
