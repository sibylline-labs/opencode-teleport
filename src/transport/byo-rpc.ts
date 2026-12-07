import {
  parseCommitSha,
  parseLeaseId,
  parseTeleportBundle,
  TeleportError,
  TELEPORT_BUNDLE_VERSION,
  type LeaseStoreDocument,
  type SessionId,
  type TeleportBundleV1,
} from "../core/index";
import { buildAttachCommand, OpenCodeServerClient } from "../opencode/index";
import type {
  PullBundleOptions,
  PushBundleOptions,
  PushBundleResult,
  RemoteStatusResult,
  RemoteTarget,
  TeleportTransport,
} from "./types";

export const TELEPORT_RPC_ID = "opencode-teleport" as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class ByoRpcTransport implements TeleportTransport {
  readonly kind = "rpc" as const;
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

    // 1. Materialize workspace & acquire remote_active lease via remote plugin RPC
    const rpcOut = await this.client.callPluginRpc(
      TELEPORT_RPC_ID,
      "receive",
      { bundle: validated, force: options?.force === true },
      this.target.directory,
    );
    if (
      !isRecord(rpcOut) ||
      typeof rpcOut["directory"] !== "string" ||
      typeof rpcOut["head_sha"] !== "string" ||
      typeof rpcOut["lease_id"] !== "string"
    ) {
      throw new TeleportError("transport_error", "Remote teleport RPC receive returned malformed response.");
    }
    const remoteDirectory = rpcOut["directory"];
    const headSha = parseCommitSha(rpcOut["head_sha"], "rpc.receive.head_sha");
    const leaseId = parseLeaseId(rpcOut["lease_id"], "rpc.receive.lease_id");

    // 2. Import session directly onto remote opencode serve HTTP API
    await this.client.importSession(validated.session, remoteDirectory, { replaceExisting: true });

    return {
      sessionId,
      remoteUrl: this.client.baseUrl,
      remoteDirectory,
      headSha,
      leaseId,
      transport: "rpc",
      attachCommand: buildAttachCommand({
        serverUrl: this.client.baseUrl,
        sessionId,
        directory: remoteDirectory,
      }),
    };
  }

  async pullBundle(sessionId: SessionId, options?: PullBundleOptions): Promise<TeleportBundleV1> {
    // 1. Quiesce and export session via OpenCode V2 HTTP API
    await this.client.quiesce(sessionId, this.target.directory);
    const session = await this.client.exportSession(sessionId, this.target.directory);

    // 2. Capture remote workspace & release remote lease via plugin RPC
    const rpcInput: Record<string, unknown> = { session_id: sessionId };
    if (options?.baseSha !== undefined) rpcInput["base_sha"] = options.baseSha;
    if (options?.limits?.maxUntrackedTotalBytes !== undefined) {
      rpcInput["max_untracked_bytes"] = options.limits.maxUntrackedTotalBytes;
    }

    const rpcOut = await this.client.callPluginRpc(
      TELEPORT_RPC_ID,
      "export",
      rpcInput,
      this.target.directory,
    );
    if (!isRecord(rpcOut)) {
      throw new TeleportError("transport_error", "Remote teleport RPC export returned malformed response.");
    }

    return parseTeleportBundle(
      {
        version: TELEPORT_BUNDLE_VERSION,
        repo: rpcOut["repo"],
        git_bundle: rpcOut["git_bundle"],
        worktree_patch: rpcOut["worktree_patch"],
        ...(rpcOut["staged_patch"] !== undefined ? { staged_patch: rpcOut["staged_patch"] } : {}),
        ...(rpcOut["unstaged_patch"] !== undefined ? { unstaged_patch: rpcOut["unstaged_patch"] } : {}),
        untracked_archive: rpcOut["untracked_archive"],
        session,
        lease: rpcOut["lease"],
      },
      options?.limits,
    );
  }

  async remoteStatus(): Promise<RemoteStatusResult> {
    const rpcOut = await this.client.callPluginRpc(TELEPORT_RPC_ID, "status", {}, this.target.directory);
    if (
      !isRecord(rpcOut) ||
      typeof rpcOut["directory"] !== "string" ||
      typeof rpcOut["branch"] !== "string" ||
      typeof rpcOut["head_sha"] !== "string" ||
      typeof rpcOut["dirty_count"] !== "number" ||
      !isRecord(rpcOut["leases"])
    ) {
      throw new TeleportError("transport_error", "Remote teleport RPC status returned malformed response.");
    }
    return {
      url: this.client.baseUrl,
      directory: rpcOut["directory"],
      branch: rpcOut["branch"],
      headSha: parseCommitSha(rpcOut["head_sha"], "rpc.status.head_sha"),
      dirtyCount: rpcOut["dirty_count"],
      leases: rpcOut["leases"] as unknown as LeaseStoreDocument,
    };
  }
}
