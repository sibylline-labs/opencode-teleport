import { parseSessionId, type SessionId } from "../core/index";

export interface OpenCodeSessionSummary {
  readonly id: SessionId;
  readonly title: string;
  readonly directory: string | null;
  readonly updatedAt: number | null;
  readonly active: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tryParseSessionId(raw: unknown): SessionId | null {
  if (typeof raw !== "string") return null;
  try {
    return parseSessionId(raw);
  } catch {
    return null;
  }
}

/** Parses `GET /api/session/active` (`{ data: { ses_...: { type: "running" } } }`). */
export function parseActiveSessionIds(raw: unknown): Set<SessionId> {
  const payload = isRecord(raw) && isRecord(raw["data"]) ? raw["data"] : raw;
  const active = new Set<SessionId>();
  if (!isRecord(payload)) return active;
  for (const [key, value] of Object.entries(payload)) {
    const id = tryParseSessionId(key);
    if (id === null) continue;
    if (isRecord(value)) {
      const type = value["type"];
      if (type === undefined || type === "running" || type === "busy") {
        active.add(id);
      }
    } else if (value === true) {
      active.add(id);
    }
  }
  return active;
}

/** Parses `GET /api/session` list payloads into concise summaries. */
export function parseSessionList(raw: unknown, activeIds: ReadonlySet<SessionId>): OpenCodeSessionSummary[] {
  const list = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw["data"])
      ? raw["data"]
      : [];
  const results: OpenCodeSessionSummary[] = [];
  for (const entry of list) {
    if (!isRecord(entry)) continue;
    const id = tryParseSessionId(entry["id"]);
    if (id === null) continue;
    const title = typeof entry["title"] === "string" && entry["title"].trim().length > 0 ? entry["title"].trim() : id;
    const loc = isRecord(entry["location"]) ? entry["location"] : undefined;
    const directory =
      typeof loc?.["directory"] === "string"
        ? loc["directory"]
        : typeof entry["directory"] === "string"
          ? entry["directory"]
          : null;
    const time = isRecord(entry["time"]) ? entry["time"] : undefined;
    const updatedAt = typeof time?.["updated"] === "number" ? time["updated"] : null;
    results.push({ id, title, directory, updatedAt, active: activeIds.has(id) });
  }
  return results;
}
