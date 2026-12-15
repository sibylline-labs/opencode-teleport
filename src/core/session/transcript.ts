import type { CommitSha, SessionExportPayload } from "../types/index";

/** Target ceiling for cloud session transcripts before compaction-tail trimming kicks in. */
export const CLOUD_SESSION_TRIM_TARGET_BYTES = 8 * 1024 * 1024;

export interface TrimSessionResult {
  readonly session: SessionExportPayload;
  readonly trimmedCount: number;
  readonly anchorMessageId: string | null;
  readonly originalBytes: number;
  readonly trimmedBytes: number;
}

export interface StitchSessionResult {
  readonly session: SessionExportPayload;
  readonly stitchedPrefixCount: number;
}

export interface RedactSessionResult {
  readonly session: SessionExportPayload;
  readonly redactedCount: number;
}

const SKIP_REDACTION_KEYS = new Set(["id", "session_id", "sessionID", "message_id", "messageID", "projectID", "call_id"]);

/**
 * Known credential patterns matching both local secret rules and cloud VM scanners.
 * Replaced with `[REDACTED]` in cloud-bound transcript copies only; local history is never mutated.
 */
const TRANSCRIPT_CREDENTIAL_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
  /(?<![A-Za-z0-9])(?:github_pat_[A-Za-z0-9_]{22,}|gh[pousr]_[A-Za-z0-9_]{30,}|lin_api_[A-Za-z0-9_-]{20,}|sibdc_[A-Za-z0-9_-]{20,}|sib_[A-Za-z0-9_-]{20,}|obl_[A-Za-z0-9_-]{20,}|oly_[A-Za-z0-9_-]{20,}|oc_sk_[A-Za-z0-9_-]{20,}|dat_[A-Za-z0-9_-]{20,}|pylf_[A-Za-z0-9_-]{20,}|dgr_[A-Za-z0-9_-]{20,}|sk_[A-Za-z0-9_-]{20,}|rk_live_[A-Za-z0-9_-]{20,}|sk-ant-[A-Za-z0-9_-]{20,}|sk-proj-[A-Za-z0-9_-]{20,}|sk_live_[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9_-]{20,}|glpat-[A-Za-z0-9_-]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|xox[abprs]-[A-Za-z0-9-]{20,})/g,
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function messageIdOf(msg: Record<string, unknown>): string | null {
  const top = msg["id"];
  if (typeof top === "string" && top.length > 0) return top;
  const info = msg["info"];
  if (isRecord(info) && typeof info["id"] === "string" && info["id"].length > 0) return info["id"];
  return null;
}

function isCompletedCompaction(msg: Record<string, unknown>): boolean {
  if (msg["type"] === "compaction") {
    const status = msg["status"];
    return status === undefined || status === "completed";
  }
  const info = msg["info"];
  if (isRecord(info) && info["type"] === "compaction") {
    const status = info["status"];
    return status === undefined || status === "completed";
  }
  return false;
}

function compactionKeepIdOf(msg: Record<string, unknown>): string | null {
  const meta = msg["metadata"];
  if (isRecord(meta) && typeof meta["keepID"] === "string" && meta["keepID"].length > 0) {
    return meta["keepID"];
  }
  const info = msg["info"];
  if (isRecord(info) && isRecord(info["metadata"])) {
    const keepId = info["metadata"]["keepID"];
    if (typeof keepId === "string" && keepId.length > 0) return keepId;
  }
  return null;
}

export function sessionPayloadByteLength(session: SessionExportPayload): number {
  return Buffer.byteLength(JSON.stringify(session), "utf8");
}

/**
 * Trims pre-compaction history when a session export exceeds `maxBytes`, starting at the
 * latest compaction's `keepID` anchor (preserving recent context) when that fits within
 * `maxBytes`, or else at the latest completed `compaction` checkpoint itself.
 *
 * Pre-compaction messages are never sent to the LLM again; on pull back to the originating
 * host, `stitchSessionHistory` reattaches the local prefix losslessly.
 */
export function trimSessionToCompaction(
  session: SessionExportPayload,
  maxBytes: number,
): TrimSessionResult {
  const originalBytes = sessionPayloadByteLength(session);
  if (originalBytes <= maxBytes || session.messages.length === 0) {
    return {
      session,
      trimmedCount: 0,
      anchorMessageId: null,
      originalBytes,
      trimmedBytes: originalBytes,
    };
  }

  let compIdx = -1;
  for (let i = session.messages.length - 1; i >= 0; i--) {
    if (isCompletedCompaction(session.messages[i]!)) {
      compIdx = i;
      break;
    }
  }
  if (compIdx <= 0) {
    return {
      session,
      trimmedCount: 0,
      anchorMessageId: null,
      originalBytes,
      trimmedBytes: originalBytes,
    };
  }

  // Prefer keepID (preserves OpenCode's <recent-context> window alongside the compaction summary)
  const keepId = compactionKeepIdOf(session.messages[compIdx]!);
  if (keepId !== null) {
    const keepIdx = session.messages.findIndex((m) => messageIdOf(m) === keepId);
    if (keepIdx > 0 && keepIdx <= compIdx) {
      const keepSession: SessionExportPayload = {
        info: session.info,
        messages: session.messages.slice(keepIdx),
      };
      const keepBytes = sessionPayloadByteLength(keepSession);
      if (keepBytes <= maxBytes) {
        return {
          session: keepSession,
          trimmedCount: keepIdx,
          anchorMessageId: messageIdOf(keepSession.messages[0]!),
          originalBytes,
          trimmedBytes: keepBytes,
        };
      }
    }
  }

  // Fallback: start right at the latest completed compaction checkpoint
  const compSession: SessionExportPayload = {
    info: session.info,
    messages: session.messages.slice(compIdx),
  };
  const compBytes = sessionPayloadByteLength(compSession);
  return {
    session: compSession,
    trimmedCount: compIdx,
    anchorMessageId: messageIdOf(compSession.messages[0]!),
    originalBytes,
    trimmedBytes: compBytes,
  };
}

/**
 * Losslessly restores pre-compaction local messages when pulling a trimmed remote transcript
 * back onto the originating host. Matches the first pulled message ID against `localBackup`
 * and prepends all earlier local messages while deduplicating any colliding message IDs.
 */
export function stitchSessionHistory(
  localBackup: SessionExportPayload,
  pulled: SessionExportPayload,
): StitchSessionResult {
  if (localBackup.messages.length === 0 || pulled.messages.length === 0) {
    return { session: pulled, stitchedPrefixCount: 0 };
  }
  const firstPulledId = messageIdOf(pulled.messages[0]!);
  if (firstPulledId === null) {
    return { session: pulled, stitchedPrefixCount: 0 };
  }
  const anchorIdx = localBackup.messages.findIndex((m) => messageIdOf(m) === firstPulledId);
  if (anchorIdx <= 0) {
    return { session: pulled, stitchedPrefixCount: 0 };
  }

  const pulledIds = new Set<string>();
  for (const m of pulled.messages) {
    const id = messageIdOf(m);
    if (id !== null) pulledIds.add(id);
  }
  const prefix = localBackup.messages.slice(0, anchorIdx).filter((m) => {
    const id = messageIdOf(m);
    return id === null || !pulledIds.has(id);
  });
  if (prefix.length === 0) {
    return { session: pulled, stitchedPrefixCount: 0 };
  }

  return {
    session: {
      info: pulled.info,
      messages: [...prefix, ...pulled.messages],
    },
    stitchedPrefixCount: prefix.length,
  };
}

function redactString(input: string): { readonly value: string; readonly count: number } {
  let value = input;
  let count = 0;
  for (const pattern of TRANSCRIPT_CREDENTIAL_PATTERNS) {
    pattern.lastIndex = 0;
    value = value.replace(pattern, () => {
      count += 1;
      return "[REDACTED]";
    });
  }
  return { value, count };
}

function redactUnknown(value: unknown, key?: string): { readonly value: unknown; readonly count: number } {
  if (key !== undefined && SKIP_REDACTION_KEYS.has(key)) {
    return { value, count: 0 };
  }
  if (typeof value === "string") {
    return redactString(value);
  }
  if (Array.isArray(value)) {
    let total = 0;
    let changed = false;
    const out = value.map((item) => {
      const r = redactUnknown(item);
      if (r.count > 0) {
        total += r.count;
        changed = true;
      }
      return r.value;
    });
    return changed ? { value: out, count: total } : { value, count: 0 };
  }
  if (isRecord(value)) {
    let total = 0;
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const r = redactUnknown(v, k);
      if (r.count > 0) {
        total += r.count;
        changed = true;
      }
      out[k] = r.value;
    }
    return changed ? { value: out, count: total } : { value, count: 0 };
  }
  return { value, count: 0 };
}

/**
 * Redacts known credential strings inside `session.messages` for cloud-bound uploads.
 * Returns a fresh payload without mutating the input session.
 */
export function redactSessionCredentials(session: SessionExportPayload): RedactSessionResult {
  const res = redactUnknown(session.messages);
  if (res.count === 0) return { session, redactedCount: 0 };
  return {
    session: {
      info: session.info,
      messages: res.value as readonly Record<string, unknown>[],
    },
    redactedCount: res.count,
  };
}

/** Shared continuation prompt sent after teleporting an active/interrupted turn to its destination host. */
export const AUTO_RESUME_PROMPT =
  "Session teleported seamlessly to this host. Continue your in-progress task from where you left off.";

const BOOKKEEPING_MESSAGE_TYPES = new Set(["idle", "model-switched"]);

/**
 * Returns true when an exported OpenCode V2 session was interrupted mid-turn before export —
 * either via `info.outcome === "interrupted"` or because the latest substantive assistant
 * message ended with `finish: "error"` and `error.type === "aborted"`.
 */
export function isInterruptedSessionExport(session: SessionExportPayload): boolean {
  const outcome = session.info["outcome"];
  if (outcome === "interrupted") return true;
  if (outcome === "succeeded") return false;
  for (let i = session.messages.length - 1; i >= 0; i--) {
    const msg = session.messages[i];
    if (!isRecord(msg)) continue;
    const type = typeof msg["type"] === "string" ? msg["type"] : undefined;
    if (type !== undefined && BOOKKEEPING_MESSAGE_TYPES.has(type)) continue;
    if (type !== "assistant" && msg["role"] !== "assistant") return false;
    const err = msg["error"];
    return msg["finish"] === "error" && isRecord(err) && err["type"] === "aborted";
  }
  return false;
}

/**
 * Cloud sandboxes materialize commits with `git checkout -f -B <branch> <head>`, which fails if
 * `branch` is literal `"HEAD"` (detached checkout). Map detached dirty pushes to a synthetic
 * branch name derived from `headSha`.
 */
export function normalizeCloudBranch(branch: string, headSha: CommitSha): string {
  return branch === "HEAD" ? `teleport/detached-${headSha.slice(0, 8)}` : branch;
}
