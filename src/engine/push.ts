import { hostname } from "node:os";
import { createErisBus, type BusHandoff, type BusState } from "../bus/index";
import {
  abortLocalHandoff,
  AUTO_RESUME_PROMPT,
  beginLocalHandoff,
  CLOUD_SESSION_TRIM_TARGET_BYTES,
  commitLocalHandoff,
  DEFAULT_CLOUD_BODY_MAX_BYTES,
  extractSessionModel,
  generateLeaseId,
  generateOpToken,
  normalizeCloudBranch,
  parseSessionId,
  parseTeleportBundle,
  redactSessionCredentials,
  TELEPORT_BUNDLE_VERSION,
  trimSessionToCompaction,
  type CommitSha,
  type LeaseId,
  type RunId,
  type SessionId,
  type TeleportLimits,
} from "../core/index";
import { captureWorkspace, inspectRepo, mutateSessionLease, returnedLeaseIds } from "../git/index";
import { OpenCodeServerClient, type OpenCodeServerConfig } from "../opencode/index";
import { createTransport, type RemoteTarget, type TeleportTransport, type TransportKind } from "../transport/index";
import type { TeleportProgressCallback } from "./progress";

export interface TeleportPushOptions {
  readonly sessionId: string;
  readonly localDir: string;
  readonly localServer: OpenCodeServerConfig;
  readonly remote: RemoteTarget;
  readonly clean?: boolean;
  readonly resume?: boolean;
  readonly force?: boolean;
  readonly limits?: Partial<TeleportLimits>;
  readonly localClient?: OpenCodeServerClient;
  readonly remoteClient?: OpenCodeServerClient;
  readonly transport?: TeleportTransport;
  readonly bus?: BusHandoff;
  readonly onProgress?: TeleportProgressCallback;
}

export interface TeleportPushResult {
  readonly sessionId: SessionId;
  readonly runId?: RunId;
  readonly leaseId: LeaseId;
  readonly branch: string;
  readonly baseSha: CommitSha;
  readonly headSha: CommitSha;
  readonly remoteUrl: string;
  readonly remoteDirectory: string;
  readonly transport: TransportKind;
  readonly attachCommand: readonly string[];
  readonly attachPassword?: string;
  readonly attachExpiresAt?: string;
  readonly resumed: boolean;
  readonly clean: boolean;
  /** Where the session's event bus subscriptions ended up; absent when it is on no bus. */
  readonly bus?: BusState;
}

export async function teleportPush(options: TeleportPushOptions): Promise<TeleportPushResult> {
  const sessionId = parseSessionId(options.sessionId);
  const localInfo = await inspectRepo(options.localDir);
  const opToken = generateOpToken();
  const startedIso = new Date().toISOString();
  const cleanMode = options.clean === true;
  const emit = (
    stage: "quiescing" | "packing" | "uploading" | "provisioning" | "resuming" | "completed",
    message: string,
    runId?: RunId,
  ) => options.onProgress?.({ operation: "push", sessionId, stage, message, ...(runId !== undefined ? { runId } : {}) });

  // Step 1 (SM1/SM2): atomically mark lease handing_off under O_EXCL lock before I/O
  await mutateSessionLease(localInfo.gitDir, sessionId, (current) => ({
    next: beginLocalHandoff(current, {
      sessionId,
      opToken,
      nowIso: startedIso,
      ...(options.force !== undefined ? { force: options.force } : {}),
    }),
    result: undefined,
  }));

  // Only a cloud session takes its bus subscriptions over; any other remote has no bus client.
  const bus = options.remote.transport === "cloud" ? (options.bus ?? createErisBus({ cwd: localInfo.worktreeRoot })) : undefined;
  let busState: BusState = "none";
  let result: TeleportPushResult;

  try {
    const localClient = options.localClient ?? new OpenCodeServerClient(options.localServer);
    const transport = options.transport ?? createTransport(options.remote);
    await transport.assertReady?.({ force: options.force === true, returned: returnedLeaseIds(localInfo.gitDir) });

    // Step 2: Hold bus events for the cloud session, so none reaches the local copy after its export
    if (bus !== undefined) busState = await bus.pause(sessionId);

    // Step 3: Check active state & quiesce local session so in-flight inbox items drain before export
    emit("quiescing", "Quiescing local session…");
    const wasActive =
      typeof localClient.isSessionActive === "function"
        ? await localClient.isSessionActive(sessionId).catch(() => false)
        : false;
    const { interrupted } = await localClient.quiesce(sessionId, localInfo.worktreeRoot);
    const shouldResume = (options.resume ?? true) && (wasActive || interrupted);

    // Step 4: Capture git state (or clean origin baseline) & run fail-closed secret/size checks
    emit("packing", cleanMode ? "Packing transcript (clean checkout)…" : "Scanning & packing workspace…");
    const captured = await captureWorkspace({
      cwd: localInfo.worktreeRoot,
      ...(cleanMode ? { clean: true } : {}),
      ...(options.limits !== undefined ? { limits: options.limits } : {}),
    });

    // Step 5: Export drained OpenCode V2 session transcript
    let session = await localClient.exportSession(sessionId, localInfo.worktreeRoot);
    const handoffModel = extractSessionModel(session.info);

    const leaseId = generateLeaseId();
    const fromHost = hostname();
    const issuedAt = new Date().toISOString();
    const isCloud = options.remote.transport === "cloud";
    const wireRepo = isCloud
      ? { ...captured.repo, branch: normalizeCloudBranch(captured.repo.branch, captured.repo.head_sha) }
      : captured.repo;

    if (isCloud) {
      const nonSessionBytes = Buffer.byteLength(
        JSON.stringify({
          version: TELEPORT_BUNDLE_VERSION,
          repo: wireRepo,
          git_bundle: captured.git_bundle,
          worktree_patch: captured.worktree_patch,
          untracked_archive: captured.untracked_archive,
          lease: { lease_id: leaseId, from_host: fromHost, issued_at: issuedAt },
        }),
        "utf8",
      );
      const sessionBudget = Math.min(
        CLOUD_SESSION_TRIM_TARGET_BYTES,
        Math.max(1024 * 1024, DEFAULT_CLOUD_BODY_MAX_BYTES - nonSessionBytes - 256 * 1024),
      );
      const trimmed = trimSessionToCompaction(session, sessionBudget);
      if (trimmed.trimmedCount > 0) {
        const origMb = (trimmed.originalBytes / (1024 * 1024)).toFixed(1);
        const newMb = (trimmed.trimmedBytes / (1024 * 1024)).toFixed(2);
        emit("packing", `Trimmed ${trimmed.trimmedCount} pre-compaction messages (${origMb} → ${newMb} MiB)…`);
        session = trimmed.session;
      }
      const redacted = redactSessionCredentials(session);
      if (redacted.redactedCount > 0) {
        emit("packing", `Redacted ${redacted.redactedCount} credential(s) from cloud transcript…`);
        session = redacted.session;
      }
    }

    const bundle = parseTeleportBundle(
      {
        version: TELEPORT_BUNDLE_VERSION,
        repo: wireRepo,
        git_bundle: captured.git_bundle,
        worktree_patch: captured.worktree_patch,
        staged_patch: captured.staged_patch,
        unstaged_patch: captured.unstaged_patch,
        untracked_archive: captured.untracked_archive,
        session,
        lease: { lease_id: leaseId, from_host: fromHost, issued_at: issuedAt },
      },
      options.limits,
    );

    // Step 6: Push bundle to remote target (materialize + session import + remote_active lease)
    const uploadMb = (Buffer.byteLength(JSON.stringify(bundle), "utf8") / (1024 * 1024)).toFixed(1);
    emit(
      "uploading",
      options.remote.transport === "cloud" ? `Uploading bundle (${uploadMb} MiB) to Cloud…` : "Pushing to remote…",
    );
    const cloudStatusMessage = (status: string): string => {
      switch (status) {
        case "queued":
          return "Cloud sandbox queued…";
        case "forking":
          return "Forking warm cloud sandbox…";
        case "granting":
          return "Hydrating repo & importing transcript…";
        case "settling":
          return "Finalizing cloud sandbox…";
        case "running":
          return "Cloud sandbox ready!";
        default:
          return `Cloud sandbox: ${status}…`;
      }
    };
    const pushed = await transport.pushBundle(bundle, {
      ...(options.force !== undefined ? { force: options.force } : {}),
      ...(options.limits !== undefined ? { limits: options.limits } : {}),
      onStatus: (status, runId) => emit("provisioning", cloudStatusMessage(status), runId),
    });

    const cloudApiUrl = pushed.cloudApiUrl ?? options.remote.cloudApiUrl;
    // Step 7 (SM1): Commit local handed_off lease ONLY after remote push succeeded (never store dat_token)
    await mutateSessionLease(localInfo.gitDir, sessionId, (current) => ({
      next: commitLocalHandoff(current, {
        sessionId,
        opToken,
        leaseId,
        fromHost,
        remote: {
          url: pushed.remoteUrl,
          directory: pushed.remoteDirectory,
          transport: pushed.transport,
          ...(options.remote.sshHost !== undefined ? { sshHost: options.remote.sshHost } : {}),
          ...(options.remote.rexHost !== undefined ? { rexHost: options.remote.rexHost } : {}),
          ...(pushed.runId !== undefined ? { runId: pushed.runId } : {}),
          ...(cloudApiUrl !== undefined ? { cloudApiUrl } : {}),
        },
        handoffHeadSha: captured.repo.head_sha,
        handoffFingerprint: captured.fingerprint,
        ...(handoffModel !== null ? { handoffModel } : {}),
        workspaceMode: cleanMode ? "clean" : "full",
        nowIso: new Date().toISOString(),
      }),
      result: undefined,
    }));

    // Step 7b: Auto-resume active/interrupted work seamlessly on the remote host
    let resumed = false;
    if (shouldResume) {
      emit("resuming", "Resuming active turn on remote…", pushed.runId);
      const remotePassword = pushed.attachPassword ?? options.remote.password;
      const remoteDirectory = pushed.remoteDirectory.length > 0 ? pushed.remoteDirectory : undefined;
      try {
        if (transport.sendPrompt !== undefined) {
          await transport.sendPrompt(sessionId, AUTO_RESUME_PROMPT, remoteDirectory);
        } else {
          const remoteClient =
            options.remoteClient ??
            new OpenCodeServerClient({
              url: pushed.remoteUrl,
              ...(remotePassword !== undefined ? { password: remotePassword } : {}),
            });
          await remoteClient.sendPrompt(sessionId, AUTO_RESUME_PROMPT, remoteDirectory);
        }
        resumed = true;
      } catch {
        resumed = false;
      }
    }

    result = {
      sessionId,
      ...(pushed.runId !== undefined ? { runId: pushed.runId } : {}),
      leaseId,
      branch: wireRepo.branch,
      baseSha: captured.repo.base_sha,
      headSha: captured.repo.head_sha,
      remoteUrl: pushed.remoteUrl,
      remoteDirectory: pushed.remoteDirectory,
      transport: pushed.transport,
      attachCommand: pushed.attachCommand,
      ...(pushed.attachPassword !== undefined ? { attachPassword: pushed.attachPassword } : {}),
      ...(pushed.attachExpiresAt !== undefined ? { attachExpiresAt: pushed.attachExpiresAt } : {}),
      resumed,
      clean: cleanMode,
    };
  } catch (err) {
    if (bus !== undefined && busState !== "none") await bus.resume(sessionId);
    // SM3: Compensating revert so handing_off is never stranded on error
    await mutateSessionLease(localInfo.gitDir, sessionId, (current) => ({
      next: abortLocalHandoff(current, { sessionId, opToken, nowIso: new Date().toISOString() }),
      result: undefined,
    }));
    throw err;
  }

  // Step 8: This machine keeps the session listed on the bus until the cloud session attaches, so wait for that.
  if (bus !== undefined && busState === "paused") busState = await bus.awaitTaken(sessionId);
  emit("completed", "Teleport complete.", result.runId);
  return busState === "none" ? result : { ...result, bus: busState };
}
