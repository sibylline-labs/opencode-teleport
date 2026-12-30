/** One live session as the event bus roster lists it. */
export interface RosterSession {
  readonly session: string;
  readonly runtime: string;
  /** The session that launched this one; null for a session nobody launched. */
  readonly callerSession: string | null;
  readonly agent?: string;
  readonly issue?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reads `eris bus roster --output json`; null when it is not a roster. An entry with no session id is dropped. */
export function parseRoster(raw: unknown): RosterSession[] | null {
  if (!isRecord(raw) || !Array.isArray(raw["sessions"])) return null;
  const sessions: RosterSession[] = [];
  for (const entry of raw["sessions"] as unknown[]) {
    if (!isRecord(entry) || typeof entry["session"] !== "string" || typeof entry["runtime"] !== "string") continue;
    const { session, runtime, caller_session: caller, agent, issue } = entry;
    sessions.push({
      session: session as string,
      runtime: runtime as string,
      callerSession: typeof caller === "string" ? caller : null,
      ...(typeof agent === "string" ? { agent } : {}),
      ...(typeof issue === "string" ? { issue } : {}),
    });
  }
  return sessions;
}

/** Every session launched by `lead`, or by one of those, nearest first. `lead` itself is left out. */
export function launchedBy(roster: readonly RosterSession[], lead: string): RosterSession[] {
  const seen = new Set([lead]);
  const found: RosterSession[] = [];
  let callers = new Set([lead]);
  while (callers.size > 0) {
    const next = roster.filter((s) => s.callerSession !== null && callers.has(s.callerSession) && !seen.has(s.session));
    for (const s of next) seen.add(s.session);
    found.push(...next);
    callers = new Set(next.map((s) => s.session));
  }
  return found;
}
