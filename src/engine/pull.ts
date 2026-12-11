import { createErisBus, type BusHandoff, type BusState } from "../bus/index";
import {
  assertLocalCanPull, extractSessionModel, parseRunId, parseSessionId, parseTeleportBundle,
  reclaimLocalLease, resolveRestoredModel, TeleportError, type CommitSha, type LeaseId,
  type LeaseRemoteRef, type RunId, type SessionId, type SessionLeaseRecord, type SessionModelRef,
  type TeleportBundleV1, type TeleportLimits,
} from "../core/index";
import {
  computeWorkspaceFingerprint, inspectRepo, materializeWorkspace, mutateSessionLease,
  readLeaseStore, readSessionLease,
} from "../git/index";
import { OpenCodeServerClient, type OpenCodeServerConfig } from "../opencode/index";
import {
  CloudTransport, createTransport, DEFAULT_CLOUD_API_URL, type CloudTransportOptions,
  type RemoteTarget, type TeleportTransport,
} from "../transport/index";
import type { TeleportProgressCallback } from "./progress";

export interface TeleportPullOptions {
  readonly sessionId?: string;
  readonly runId?: string;
  readonly localDir: string;
  readonly localServer: OpenCodeServerConfig;
  readonly remote?: Partial<RemoteTarget>;
  readonly clean?: boolean;
  readonly force?: boolean;
  readonly limits?: Partial<TeleportLimits>;
  readonly localClient?: OpenCodeServerClient;
  readonly transport?: TeleportTransport;
  readonly cloudOptions?: Omit<CloudTransportOptions, "apiUrl" | "runId">;
  readonly bus?: BusHandoff;
  readonly onProgress?: TeleportProgressCallback;
}

export interface TeleportPullResult {
  readonly sessionId: SessionId;
  readonly runId?: RunId;
  readonly leaseId: LeaseId;
  readonly branch: string;
  readonly headSha: CommitSha;
  readonly messageCount: number;
  readonly porcelainStatus: string;
  readonly clean: boolean;
  /** Where the session's event bus subscriptions ended up; absent when it is on no bus. */
  readonly bus?: BusState;
}

function resolvePullTarget(explicit: Partial<RemoteTarget> | undefined, leaseRemote: LeaseRemoteRef | null): RemoteTarget {
  const transport = explicit?.transport ?? leaseRemote?.transport ?? (explicit?.sshHost ? "ssh" : "local");
  if (transport === "cloud") {
    const cloudApiUrl = explicit?.cloudApiUrl ?? leaseRemote?.cloudApiUrl ?? explicit?.url ?? DEFAULT_CLOUD_API_URL;
    const runId = explicit?.runId ?? leaseRemote?.runId;
    return {
      url: leaseRemote?.url ?? cloudApiUrl,
      directory: "",
      transport: "cloud",
      cloudApiUrl,
      ...(runId !== undefined ? { runId } : {}),
      ...(explicit?.cloudToken !== undefined ? { cloudToken: explicit.cloudToken } : {}),
    };
  }
  const url = explicit?.url ?? leaseRemote?.url;
  const directory = explicit?.directory ?? leaseRemote?.directory;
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

function resolveUniqueHandedOffLease(gitDir: string): SessionLeaseRecord {
  const handedOff = Object.values(readLeaseStore(gitDir).sessions).filter((rec) => rec.state === "handed_off");
  if (handedOff.length === 1) return handedOff[0]!;
  if (handedOff.length === 0) {
    throw new TeleportError(
      "lease_not_handed_off",
      "No handed-off session found in .git/teleport-leases.json. Pass --session <ses_id> or a cloud <runId>.",
    );
  }
  const candidates = handedOff.map((rec) => rec.session_id).join(", ");
  throw new TeleportError(
    "invalid_arguments",
    `Multiple handed-off sessions exist (${candidates}). Specify --session <ses_id> or a cloud <runId>.`,
  );
}

function findLeaseByRunId(gitDir: string, runId: RunId): SessionLeaseRecord | undefined {
  return Object.values(readLeaseStore(gitDir).sessions).find((rec) => rec.remote?.runId === runId);
}

function buildPullTransport(
  target: RemoteTarget,
  explicit: TeleportTransport | undefined,
  cloudOptions: Omit<CloudTransportOptions, "apiUrl" | "runId"> | undefined,
): TeleportTransport {
  if (explicit !== undefined) return explicit;
  if (target.transport === "cloud" && cloudOptions !== undefined) {
    return new CloudTransport({
      ...cloudOptions,
      apiUrl: target.cloudApiUrl ?? target.url,
      ...(target.runId !== undefined ? { runId: target.runId } : {}),
    });
  }
  return createTransport(target);
}

async function resumeBus(
  options: TeleportPullOptions,
  cwd: string,
  sessionId: SessionId,
): Promise<{ readonly bus?: BusState }> {
  const state = await (options.bus ?? createErisBus({ cwd })).resume(sessionId);
  return state === "none" ? {} : { bus: state };
}

/** Materialize git state (unless clean-mode), import session, restore local provider, and reclaim lease. */
async function applyPulledBundle(params: {
  readonly gitDir: string;
  readonly worktreeRoot: string;
  readonly sessionId: SessionId;
  readonly runId?: RunId;
  readonly bundle: TeleportBundleV1;
  readonly priorModel: SessionModelRef | null | undefined;
  readonly clean: boolean;
  readonly localClient: OpenCodeServerClient;
  readonly options: TeleportPullOptions;
  readonly resumeCloudBus: boolean;
}): Promise<TeleportPullResult> {
  params.options.onProgress?.({
    operation: "pull",
    sessionId: params.sessionId,
    stage: "restoring",
    message: params.clean ? "Importing session transcript…" : "Restoring workspace & transcript…",
    ...(params.runId !== undefined ? { runId: params.runId } : {}),
  });
  const targetDir = params.clean
    ? params.worktreeRoot
    : (
        await materializeWorkspace({
          cwd: params.worktreeRoot,
          bundle: params.bundle,
          ...(params.options.limits !== undefined ? { limits: params.options.limits } : {}),
        })
      ).worktreeRoot;
  await params.localClient.importSession(params.bundle.session, targetDir, { replaceExisting: true });
  const restored = resolveRestoredModel(params.priorModel, extractSessionModel(params.bundle.session.info));
  if (restored !== null) {
    await params.localClient.setModel(params.sessionId, restored, targetDir);
  }
  await mutateSessionLease(params.gitDir, params.sessionId, (current) => ({
    next: reclaimLocalLease(current, {
      sessionId: params.sessionId,
      leaseId: params.bundle.lease.lease_id,
      nowIso: new Date().toISOString(),
    }),
    result: undefined,
  }));
  const finalInfo = await inspectRepo(targetDir);
  params.options.onProgress?.({
    operation: "pull",
    sessionId: params.sessionId,
    stage: "completed",
    message: "Pulled session back locally.",
    ...(params.runId !== undefined ? { runId: params.runId } : {}),
  });
  return {
    sessionId: params.sessionId,
    ...(params.runId !== undefined ? { runId: params.runId } : {}),
    leaseId: params.bundle.lease.lease_id,
    branch: finalInfo.branch,
    headSha: finalInfo.headSha,
    messageCount: params.bundle.session.messages.length,
    porcelainStatus: finalInfo.porcelainStatus,
    clean: params.clean,
    ...(params.resumeCloudBus ? await resumeBus(params.options, finalInfo.worktreeRoot, params.sessionId) : {}),
  };
}

export async function teleportPull(options: TeleportPullOptions): Promise<TeleportPullResult> {
  const localInfo = await inspectRepo(options.localDir);
  const currentFingerprint = await computeWorkspaceFingerprint(localInfo.worktreeRoot);
  const dirtyCount = localInfo.porcelainStatus.split("\n").filter((line) => line.trim().length > 0).length;
  const explicitRunId = options.runId !== undefined ? parseRunId(options.runId, "run_id") : undefined;
  const localClient = options.localClient ?? new OpenCodeServerClient(options.localServer);

  // Branch A: explicit cloud run ID (`teleport pull <runId>`)
  if (explicitRunId !== undefined) {
    const matchedLease =
      options.sessionId !== undefined
        ? readSessionLease(localInfo.gitDir, parseSessionId(options.sessionId))
        : findLeaseByRunId(localInfo.gitDir, explicitRunId);
    const cleanMode = options.clean === true || matchedLease?.workspace_mode === "clean";
    if (matchedLease !== undefined && matchedLease.state === "handed_off") {
      assertLocalCanPull(matchedLease, {
        sessionId: matchedLease.session_id,
        currentFingerprint,
        ...(options.force !== undefined ? { force: options.force } : {}),
      });
    } else if (!cleanMode && !options.force && dirtyCount > 0) {
      throw new TeleportError(
        "workspace_diverged",
        `Local workspace has uncommitted edits (${dirtyCount} path(s)). Commit/stash local changes or pass --force (or --clean for transcript-only) before pulling run ${explicitRunId}.`,
        { runId: explicitRunId },
      );
    }
    const remoteTarget = resolvePullTarget(
      { ...options.remote, transport: "cloud", runId: explicitRunId },
      matchedLease?.remote ?? null,
    );
    const transport = buildPullTransport(remoteTarget, options.transport, options.cloudOptions);
    const hintSession = matchedLease?.session_id ?? parseSessionId(options.sessionId ?? "ses_00000000");
    options.onProgress?.({ operation: "pull", sessionId: hintSession, stage: "exporting", message: "Exporting from cloud…", runId: explicitRunId });
    const rawBundle =
      transport instanceof CloudTransport
        ? await transport.pullByRunId(explicitRunId, {
            baseSha: localInfo.baseSha,
            ...(options.limits !== undefined ? { limits: options.limits } : {}),
            onStatus: (status, rid) => options.onProgress?.({ operation: "pull", sessionId: hintSession, stage: "exporting", message: `Cloud export: ${status}…`, ...(rid !== undefined ? { runId: rid } : {}) }),
          })
        : await transport.pullBundle(hintSession, {
            baseSha: localInfo.baseSha,
            runId: explicitRunId,
            ...(options.limits !== undefined ? { limits: options.limits } : {}),
          });
    const bundle = parseTeleportBundle(rawBundle, options.limits);
    const sessionId = bundle.session.info.id;
    const postLease = readSessionLease(localInfo.gitDir, sessionId);
    const finalClean = cleanMode || postLease?.workspace_mode === "clean";
    if (postLease !== undefined && postLease.state === "handed_off") {
      assertLocalCanPull(postLease, {
        sessionId,
        currentFingerprint,
        ...(options.force !== undefined ? { force: options.force } : {}),
      });
    }
    return applyPulledBundle({
      gitDir: localInfo.gitDir,
      worktreeRoot: localInfo.worktreeRoot,
      sessionId,
      runId: explicitRunId,
      bundle,
      priorModel: (matchedLease ?? postLease)?.handoff_model,
      clean: finalClean,
      localClient,
      options,
      resumeCloudBus: true,
    });
  }

  // Branch B: session-based pull (`teleport pull --session <ses_id>` or `teleport local`)
  const resolvedLease =
    options.sessionId !== undefined
      ? readSessionLease(localInfo.gitDir, parseSessionId(options.sessionId))
      : resolveUniqueHandedOffLease(localInfo.gitDir);
  const sessionId = options.sessionId !== undefined ? parseSessionId(options.sessionId) : resolvedLease!.session_id;
  const cleanMode = options.clean === true || resolvedLease?.workspace_mode === "clean";
  assertLocalCanPull(resolvedLease, {
    sessionId,
    currentFingerprint,
    ...(options.force !== undefined ? { force: options.force } : {}),
  });
  const remoteTarget = resolvePullTarget(options.remote, resolvedLease?.remote ?? null);
  const transport = buildPullTransport(remoteTarget, options.transport, options.cloudOptions);
  options.onProgress?.({ operation: "pull", sessionId, stage: "exporting", message: "Exporting remote session…", ...(remoteTarget.runId !== undefined ? { runId: remoteTarget.runId } : {}) });
  const rawBundle = await transport.pullBundle(sessionId, {
    baseSha: localInfo.baseSha,
    ...(remoteTarget.runId !== undefined ? { runId: remoteTarget.runId } : {}),
    ...(options.limits !== undefined ? { limits: options.limits } : {}),
    onStatus: (status, rid) => options.onProgress?.({ operation: "pull", sessionId, stage: "exporting", message: `Cloud export: ${status}…`, ...(rid !== undefined ? { runId: rid } : {}) }),
  });
  const bundle = parseTeleportBundle(rawBundle, options.limits);
  return applyPulledBundle({
    gitDir: localInfo.gitDir,
    worktreeRoot: localInfo.worktreeRoot,
    sessionId,
    ...(remoteTarget.runId !== undefined ? { runId: remoteTarget.runId } : {}),
    bundle,
    priorModel: resolvedLease?.handoff_model,
    clean: cleanMode,
    localClient,
    options,
    resumeCloudBus: remoteTarget.transport === "cloud",
  });
}
