import { randomUUID } from "node:crypto";
import { TeleportError } from "../errors/teleport-error";
import { parseRunId, parseSessionId, type RunId, type SessionId } from "../types/ids";

export const FLEET_MANIFEST_VERSION = "teleport-fleet@1" as const;
const FLEET_ID_RE = /^flt_[a-f0-9]{16}$/;

export interface FleetMember {
  readonly session_id: SessionId;
  readonly title: string;
  /** The worktree the session left, and the one it goes back to while that still exists. */
  readonly directory: string;
  readonly remote_url: string | null;
  readonly branch: string;
  /** Only the transcript was lifted, so a pull leaves the worktree alone. */
  readonly clean: boolean;
  /** The cloud run that took the session; null until one has. */
  readonly run_id: RunId | null;
}

/**
 * Which sessions were lifted together, and into which runs. Who holds a session now is not recorded here:
 * the lease in its worktree says that.
 */
export interface FleetManifest {
  readonly version: typeof FLEET_MANIFEST_VERSION;
  readonly fleet_id: string;
  readonly lead_session: SessionId;
  readonly cloud_api_url: string;
  readonly created_at: string;
  readonly members: readonly FleetMember[];
}

export function generateFleetId(): string {
  return `flt_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
}

/** A fleet id is also a file name, so nothing else may pass for one. */
export function parseFleetId(value: unknown): string {
  if (typeof value !== "string" || !FLEET_ID_RE.test(value)) {
    throw new TeleportError("invalid_arguments", "Invalid fleet id: expected flt_ and 16 hex characters.");
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(source: Record<string, unknown>, key: string): string {
  const value = source[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new TeleportError("invalid_arguments", `Invalid fleet manifest: '${key}' must be a non-empty string.`);
  }
  return value;
}

function parseMember(raw: unknown): FleetMember {
  if (!isRecord(raw)) throw new TeleportError("invalid_arguments", "Invalid fleet manifest: a member is not an object.");
  return {
    session_id: parseSessionId(raw["session_id"]),
    title: text(raw, "title"),
    directory: text(raw, "directory"),
    remote_url: raw["remote_url"] === null ? null : text(raw, "remote_url"),
    branch: text(raw, "branch"),
    clean: raw["clean"] === true,
    run_id: raw["run_id"] === null ? null : parseRunId(raw["run_id"]),
  };
}

export function parseFleetManifest(raw: unknown): FleetManifest {
  if (!isRecord(raw) || raw["version"] !== FLEET_MANIFEST_VERSION || !Array.isArray(raw["members"])) {
    throw new TeleportError("invalid_arguments", `Not a ${FLEET_MANIFEST_VERSION} manifest.`);
  }
  return {
    version: FLEET_MANIFEST_VERSION,
    fleet_id: parseFleetId(raw["fleet_id"]),
    lead_session: parseSessionId(raw["lead_session"]),
    cloud_api_url: text(raw, "cloud_api_url"),
    created_at: text(raw, "created_at"),
    members: (raw["members"] as unknown[]).map(parseMember),
  };
}
