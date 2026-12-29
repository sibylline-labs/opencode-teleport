import {
  parseRunId,
  parseSessionId,
  TeleportError,
  toSafeErrorSummary,
  type LeaseState,
  type RunId,
  type SessionId,
  type TeleportLimits,
} from "../core/index";
import { inspectRepo, readLeaseStore, returnedLeaseIds } from "../git/index";
import { buildAttachCommand, OpenCodeServerClient, type OpenCodeServerConfig } from "../opencode/index";
import {
  CloudTransport,
  DEFAULT_CLOUD_API_URL,
  normalizeCloudApiUrl,
  rexAttachCommand,
  rexHostUrl,
  type CloudFetch,
} from "../transport/index";
import type { TeleportProgressCallback } from "./progress";
import { teleportPush, type TeleportPushResult } from "./push";
import { openRexBatch, sessionsElsewhere, wasStopped, type RexBatchTarget } from "./rex-batch";

const INTERNAL_SESSION_RE = /^bus-filter:/i;

export interface OffloadableSession {
  readonly sessionId: SessionId;
  readonly title: string;
  readonly directory: string | null;
  readonly active: boolean;
  readonly isCurrent: boolean;
  readonly leaseState: LeaseState;
  readonly runId?: RunId;
}

export interface OffloadFailure {
  readonly sessionId: SessionId;
  readonly code: string;
  readonly message: string;
}

export interface TeleportOffloadResult {
  readonly succeeded: readonly TeleportPushResult[];
  readonly failed: readonly OffloadFailure[];
  /** The Rex host the sessions went to; absent for the cloud. */
  readonly rexHost?: string;
}

export interface ResolvedAttachInfo {
  readonly sessionId: SessionId;
  readonly runId?: RunId;
  /** Set when attaching needs a new tunnel to this Rex host; `remoteUrl` then only names the host. */
  readonly rexHost?: string;
  readonly remoteUrl: string;
  readonly remoteDirectory: string;
  readonly attachCommand: readonly string[];
  readonly attachPassword?: string;
  readonly attachExpiresAt?: string;
}

export async function listOffloadableSessions(options: {
  readonly localServer: OpenCodeServerConfig;
  readonly localDir: string;
  readonly currentSessionId?: string;
  readonly limit?: number;
  readonly localClient?: OpenCodeServerClient;
}): Promise<OffloadableSession[]> {
  const client = options.localClient ?? new OpenCodeServerClient(options.localServer);
  const sessions = await client.listSessions(options.limit ?? 50);
  let leaseSessions: Record<string, { readonly state: LeaseState; readonly remote: { readonly runId?: RunId } | null }> = {};
  try {
    const info = await inspectRepo(options.localDir);
    leaseSessions = readLeaseStore(info.gitDir).sessions;
  } catch {
    leaseSessions = {};
  }

  const items: OffloadableSession[] = [];
  for (const s of sessions) {
    if (INTERNAL_SESSION_RE.test(s.title)) continue;
    const lease = leaseSessions[s.id];
    const leaseState: LeaseState = lease?.state ?? "local_active";
    if (leaseState === "handed_off") continue;
    items.push({
      sessionId: s.id,
      title: s.title,
      directory: s.directory,
      active: s.active,
      isCurrent: options.currentSessionId === s.id,
      leaseState,
      ...(lease?.remote?.runId !== undefined ? { runId: lease.remote.runId } : {}),
    });
  }

  items.sort((a, b) => {
    if (a.active !== b.active) return a.active ? -1 : 1;
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? 1 : -1;
    return a.title.localeCompare(b.title);
  });
  return items;
}

export async function teleportOffload(options: {
  readonly sessionIds: readonly string[];
  readonly localDir: string;
  readonly localServer: OpenCodeServerConfig;
  readonly cloudApiUrl?: string;
  /** Moves the sessions to a Rex host instead of the cloud. */
  readonly rex?: RexBatchTarget;
  readonly clean?: boolean;
  readonly resume?: boolean;
  readonly force?: boolean;
  readonly limits?: Partial<TeleportLimits>;
  readonly env?: Record<string, string | undefined>;
  readonly fetchFn?: CloudFetch;
  readonly sleepFn?: (ms: number) => Promise<void>;
  readonly nowFn?: () => number;
  readonly onProgress?: TeleportProgressCallback;
}): Promise<TeleportOffloadResult> {
  const apiUrl = normalizeCloudApiUrl(options.cloudApiUrl ?? DEFAULT_CLOUD_API_URL);
  const succeeded: TeleportPushResult[] = [];
  const failed: OffloadFailure[] = [];

  const sessionIds = options.sessionIds.map((id) => parseSessionId(id));
  const elsewhere =
    options.rex !== undefined
      ? await sessionsElsewhere(new OpenCodeServerClient(options.localServer), options.localDir, sessionIds)
      : new Map<SessionId, string>();
  const rex =
    options.rex !== undefined && elsewhere.size < sessionIds.length
      ? await openRexBatch(options.rex, {
          force: options.force === true,
          returned: returnedLeaseIds((await inspectRepo(options.localDir)).gitDir),
        })
      : undefined;
  const stopped = (err: TeleportError): TeleportError => {
    if (succeeded.length === 0) return err;
    const moved = succeeded.map((r) => r.sessionId).join(", ");
    return new TeleportError(err.code, `${err.message} Already moved to '${options.rex?.host}': ${moved}.`);
  };

  for (const [index, sessionId] of sessionIds.entries()) {
    const directory = elsewhere.get(sessionId);
    if (directory !== undefined) {
      const message = `Works in ${directory}, not in this worktree. Offload it from there.`;
      failed.push({ sessionId, code: "invalid_arguments", message });
      continue;
    }
    const position = sessionIds.length > 1 ? `${index + 1}/${sessionIds.length} · ` : "";
    try {
      const transport = rex?.transport ?? new CloudTransport({
        apiUrl,
        ...(options.env !== undefined ? { env: options.env } : {}),
        ...(options.fetchFn !== undefined ? { fetchFn: options.fetchFn } : {}),
        ...(options.sleepFn !== undefined ? { sleepFn: options.sleepFn } : {}),
        ...(options.nowFn !== undefined ? { nowFn: options.nowFn } : {}),
      });
      const res = await teleportPush({
        sessionId,
        localDir: options.localDir,
        localServer: options.localServer,
        remote: rex?.remote ?? { url: apiUrl, directory: "", transport: "cloud", cloudApiUrl: apiUrl },
        transport,
        ...(options.clean !== undefined ? { clean: options.clean } : {}),
        ...(options.resume !== undefined ? { resume: options.resume } : {}),
        ...(options.force !== undefined ? { force: options.force } : {}),
        ...(options.limits !== undefined ? { limits: options.limits } : {}),
        ...(options.onProgress !== undefined
          ? {
              onProgress: (ev) =>
                options.onProgress?.({ ...ev, operation: "offload", message: `${position}${ev.message}` }),
            }
          : {}),
      });
      succeeded.push(res);
    } catch (err) {
      if (wasStopped(err)) throw stopped(err);
      const safe = toSafeErrorSummary(err);
      failed.push({ sessionId, code: safe.code, message: safe.message });
    }
  }
  if (options.rex === undefined) return { succeeded, failed };
  const resumed = await rex?.resume().catch((err: unknown) => {
    throw wasStopped(err) ? stopped(err) : err;
  });
  return {
    succeeded: succeeded.map((r) => ({ ...r, resumed: resumed?.has(r.sessionId) === true })),
    failed,
    rexHost: options.rex.host,
  };
}

/** Resolves a handed-off cloud or BYO session for attach, minting a fresh cloud DAT when applicable. */
export async function resolveAttachInfo(options: {
  readonly localDir: string;
  readonly sessionId?: string;
  readonly runId?: string;
  readonly cloudApiUrl?: string;
  readonly remoteUrl?: string;
  readonly remoteDir?: string;
  readonly rexHost?: string;
  readonly remotePassword?: string;
  readonly env?: Record<string, string | undefined>;
  readonly fetchFn?: CloudFetch;
}): Promise<ResolvedAttachInfo> {
  let matchedLease = undefined;
  try {
    const info = await inspectRepo(options.localDir);
    const store = readLeaseStore(info.gitDir);
    if (options.sessionId !== undefined) {
      matchedLease = store.sessions[parseSessionId(options.sessionId)];
    } else if (options.runId !== undefined) {
      const rid = parseRunId(options.runId, "run_id");
      matchedLease = Object.values(store.sessions).find((r) => r.remote?.runId === rid);
    } else {
      const handedOff = Object.values(store.sessions).filter((r) => r.state === "handed_off");
      if (handedOff.length === 1) matchedLease = handedOff[0];
    }
  } catch {
    matchedLease = undefined;
  }

  const runId =
    options.runId !== undefined
      ? parseRunId(options.runId, "run_id")
      : matchedLease?.remote?.runId;
  const sessionId =
    options.sessionId !== undefined
      ? parseSessionId(options.sessionId)
      : matchedLease?.session_id;

  if (runId !== undefined) {
    if (sessionId === undefined) {
      throw new TeleportError("invalid_arguments", "Attach requires --session <ses_id> alongside --run <run_id>.");
    }
    const apiUrl = normalizeCloudApiUrl(
      options.cloudApiUrl ?? matchedLease?.remote?.cloudApiUrl ?? DEFAULT_CLOUD_API_URL,
    );
    const cloud = new CloudTransport({
      apiUrl,
      runId,
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.fetchFn !== undefined ? { fetchFn: options.fetchFn } : {}),
    });
    const minted = await cloud.mintAttachToken(runId);
    const attachUrl = matchedLease?.remote?.url ?? minted.attach_url;
    return {
      sessionId,
      runId,
      remoteUrl: attachUrl,
      remoteDirectory: "",
      attachCommand: buildAttachCommand({ serverUrl: attachUrl, sessionId }),
      attachPassword: minted.attach_password,
      attachExpiresAt: minted.expires_at,
    };
  }

  if (sessionId === undefined) {
    throw new TeleportError(
      "config_missing",
      "Attach requires --session <ses_id> (or a single handed-off session in this repository).",
    );
  }
  const rexHost = options.rexHost ?? (options.remoteUrl === undefined ? matchedLease?.remote?.rexHost : undefined);
  if (rexHost !== undefined) {
    return {
      sessionId,
      rexHost,
      remoteUrl: rexHostUrl(rexHost),
      remoteDirectory: options.remoteDir ?? matchedLease?.remote?.directory ?? "",
      attachCommand: rexAttachCommand(sessionId),
    };
  }
  const remoteUrl = options.remoteUrl ?? matchedLease?.remote?.url;
  if (remoteUrl === undefined) {
    throw new TeleportError(
      "config_missing",
      "Attach requires --remote <url>, --run <run_id>, or a handed-off session lease.",
    );
  }
  const remoteDirectory = options.remoteDir ?? matchedLease?.remote?.directory ?? "";
  return {
    sessionId,
    remoteUrl,
    remoteDirectory,
    attachCommand: buildAttachCommand({
      serverUrl: remoteUrl,
      sessionId,
      ...(remoteDirectory.length > 0 ? { directory: remoteDirectory } : {}),
    }),
    ...(options.remotePassword !== undefined ? { attachPassword: options.remotePassword } : {}),
  };
}
