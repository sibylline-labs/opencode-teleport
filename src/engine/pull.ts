import {
  assertLocalCanPull,
  parseSessionId,
  parseTeleportBundle,
  reclaimLocalLease,
  TeleportError,
  type CommitSha,
  type LeaseId,
  type SessionId,
  type TeleportLimits,
} from "../core/index";
import {
  computeWorkspaceFingerprint,
  inspectRepo,
  materializeWorkspace,
  mutateSessionLease,
  readSessionLease,
} from "../git/index";
import { OpenCodeServerClient, type OpenCodeServerConfig } from "../opencode/index";
import { createTransport, type RemoteTarget, type TeleportTransport } from "../transport/index";

export interface TeleportPullOptions {
  readonly sessionId: string;
  readonly localDir: string;
  readonly localServer: OpenCodeServerConfig;
  readonly remote?: Partial<RemoteTarget>;
  readonly force?: boolean;
  readonly limits?: Partial<TeleportLimits>;
  readonly localClient?: OpenCodeServerClient;
  readonly transport?: TeleportTransport;
}

export interface TeleportPullResult {
  readonly sessionId: SessionId;
  readonly leaseId: LeaseId;
  readonly branch: string;
  readonly headSha: CommitSha;
  readonly messageCount: number;
  readonly porcelainStatus: string;
}

function resolvePullTarget(
  explicit: Partial<RemoteTarget> | undefined,
  leaseRemote: {
    readonly url: string;
    readonly directory: string;
    readonly transport: "local" | "rpc" | "ssh";
    readonly sshHost?: string;
  } | null,
): RemoteTarget {
  const url = explicit?.url ?? leaseRemote?.url;
  const directory = explicit?.directory ?? leaseRemote?.directory;
  const transport = explicit?.transport ?? leaseRemote?.transport ?? (explicit?.sshHost ? "ssh" : "local");
  const sshHost = explicit?.sshHost ?? leaseRemote?.sshHost;

  if (url === undefined || directory === undefined) {
    throw new TeleportError(
      "config_missing",
      "Cannot determine remote target for pull. Pass --remote and --remote-dir (or push this session first).",
    );
  }
  return {
    url,
    directory,
    transport,
    ...(explicit?.password !== undefined ? { password: explicit.password } : {}),
    ...(explicit?.username !== undefined ? { username: explicit.username } : {}),
    ...(sshHost !== undefined ? { sshHost } : {}),
  };
}

export async function teleportPull(options: TeleportPullOptions): Promise<TeleportPullResult> {
  const sessionId = parseSessionId(options.sessionId);
  const localInfo = await inspectRepo(options.localDir);
  const lease = readSessionLease(localInfo.gitDir, sessionId);
  const currentFingerprint = await computeWorkspaceFingerprint(localInfo.worktreeRoot);

  // Step 1: Verify local lease is handed_off and local copy has not diverged (unless --force)
  assertLocalCanPull(lease, {
    sessionId,
    currentFingerprint,
    ...(options.force !== undefined ? { force: options.force } : {}),
  });

  const remoteTarget = resolvePullTarget(options.remote, lease?.remote ?? null);
  const transport = options.transport ?? createTransport(remoteTarget);
  const localClient = options.localClient ?? new OpenCodeServerClient(options.localServer);

  // Step 2: Pull bundle from remote (quiesces remote, exports session & git delta, releases remote lease)
  const rawBundle = await transport.pullBundle(sessionId, {
    baseSha: localInfo.baseSha,
    ...(options.limits !== undefined ? { limits: options.limits } : {}),
  });
  const bundle = parseTeleportBundle(rawBundle, options.limits);

  // Step 3: Materialize remote git state locally (rolls back automatically on any apply error)
  const materialized = await materializeWorkspace({
    cwd: localInfo.worktreeRoot,
    bundle,
    ...(options.limits !== undefined ? { limits: options.limits } : {}),
  });

  // Step 4: Replace local session transcript atomically (with backup/restore rollback on failure)
  await localClient.importSession(bundle.session, materialized.worktreeRoot, { replaceExisting: true });

  // Step 5 (SM1): Reclaim local writer lease only after both workspace and session are restored
  await mutateSessionLease(localInfo.gitDir, sessionId, (current) => ({
    next: reclaimLocalLease(current, {
      sessionId,
      leaseId: bundle.lease.lease_id,
      nowIso: new Date().toISOString(),
    }),
    result: undefined,
  }));

  const finalInfo = await inspectRepo(materialized.worktreeRoot);
  return {
    sessionId,
    leaseId: bundle.lease.lease_id,
    branch: finalInfo.branch,
    headSha: finalInfo.headSha,
    messageCount: bundle.session.messages.length,
    porcelainStatus: finalInfo.porcelainStatus,
  };
}
