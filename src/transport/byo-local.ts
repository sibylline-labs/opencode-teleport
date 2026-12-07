import { hostname } from "node:os";
import {
  acceptRemoteLease,
  generateLeaseId,
  parseTeleportBundle,
  releaseRemoteLease,
  TELEPORT_BUNDLE_VERSION,
  type SessionId,
  type TeleportBundleV1,
} from "../core/index";
import {
  captureWorkspace,
  inspectRepo,
  materializeWorkspace,
  mutateSessionLease,
  readLeaseStore,
} from "../git/index";
import { buildAttachCommand, OpenCodeServerClient } from "../opencode/index";
import type {
  PullBundleOptions,
  PushBundleOptions,
  PushBundleResult,
  RemoteStatusResult,
  RemoteTarget,
  TeleportTransport,
} from "./types";

export class ByoLocalTransport implements TeleportTransport {
  readonly kind = "local" as const;
  private readonly target: RemoteTarget;
  private readonly client: OpenCodeServerClient;

  constructor(target: RemoteTarget, client?: OpenCodeServerClient) {
    this.target = target;
    this.client =
      client ??
      new OpenCodeServerClient({
        url: target.url,
        ...(target.password !== undefined ? { password: target.password } : {}),
        ...(target.username !== undefined ? { username: target.username } : {}),
      });
  }

  async pushBundle(bundle: TeleportBundleV1, options?: PushBundleOptions): Promise<PushBundleResult> {
    const validated = parseTeleportBundle(bundle, options?.limits);
    const sessionId = validated.session.info.id;
    const remoteInfo = await inspectRepo(this.target.directory);
    const nowIso = new Date().toISOString();

    const priorLease = await mutateSessionLease(remoteInfo.gitDir, sessionId, (current) => ({
      next: acceptRemoteLease(current, {
        sessionId,
        leaseId: validated.lease.lease_id,
        fromHost: validated.lease.from_host,
        nowIso,
        ...(options?.force !== undefined ? { force: options.force } : {}),
      }),
      result: current,
    }));

    try {
      const materialized = await materializeWorkspace({
        cwd: this.target.directory,
        bundle: validated,
        ...(options?.limits !== undefined ? { limits: options.limits } : {}),
      });
      await this.client.importSession(validated.session, materialized.worktreeRoot, { replaceExisting: true });

      return {
        sessionId,
        remoteUrl: this.client.baseUrl,
        remoteDirectory: materialized.worktreeRoot,
        headSha: materialized.headSha,
        leaseId: validated.lease.lease_id,
        transport: "local",
        attachCommand: buildAttachCommand({
          serverUrl: this.client.baseUrl,
          sessionId,
          directory: materialized.worktreeRoot,
        }),
      };
    } catch (err) {
      await mutateSessionLease(remoteInfo.gitDir, sessionId, () => ({ next: priorLease, result: undefined }));
      throw err;
    }
  }

  async pullBundle(sessionId: SessionId, options?: PullBundleOptions): Promise<TeleportBundleV1> {
    const remoteInfo = await inspectRepo(this.target.directory);
    await this.client.quiesce(sessionId, remoteInfo.worktreeRoot);
    const session = await this.client.exportSession(sessionId, remoteInfo.worktreeRoot);
    const captured = await captureWorkspace({
      cwd: remoteInfo.worktreeRoot,
      ...(options?.baseSha !== undefined ? { baseSha: options.baseSha } : {}),
      ...(options?.limits !== undefined ? { limits: options.limits } : {}),
    });

    const leaseId = generateLeaseId();
    const nowIso = new Date().toISOString();
    await mutateSessionLease(remoteInfo.gitDir, sessionId, (current) => ({
      next: releaseRemoteLease(current, { sessionId, leaseId, nowIso }),
      result: undefined,
    }));

    return parseTeleportBundle(
      {
        version: TELEPORT_BUNDLE_VERSION,
        repo: captured.repo,
        git_bundle: captured.git_bundle,
        worktree_patch: captured.worktree_patch,
        staged_patch: captured.staged_patch,
        unstaged_patch: captured.unstaged_patch,
        untracked_archive: captured.untracked_archive,
        session,
        lease: { lease_id: leaseId, from_host: hostname(), issued_at: nowIso },
      },
      options?.limits,
    );
  }

  async remoteStatus(): Promise<RemoteStatusResult> {
    const info = await inspectRepo(this.target.directory);
    const dirtyCount = info.porcelainStatus
      .split("\n")
      .filter((line) => line.trim().length > 0).length;
    return {
      url: this.client.baseUrl,
      directory: info.worktreeRoot,
      branch: info.branch,
      headSha: info.headSha,
      dirtyCount,
      leases: readLeaseStore(info.gitDir),
    };
  }
}
