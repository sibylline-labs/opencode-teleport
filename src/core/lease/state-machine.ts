import { TeleportError } from "../errors/teleport-error";
import type { SessionModelRef } from "../types/bundle";
import type { CommitSha, LeaseId, RunId, SessionId } from "../types/ids";

export const LEASE_STORE_VERSION = 1 as const;
export const DEFAULT_IN_FLIGHT_TIMEOUT_MS = 5 * 60 * 1000;

export type LeaseState = "local_active" | "handing_off" | "handed_off" | "remote_active" | "released";

export type SettledLeaseState = Exclude<LeaseState, "handing_off">;

export type WorkspaceMode = "full" | "clean";

export interface LeaseRemoteRef {
  readonly url: string;
  readonly directory: string;
  readonly transport: "local" | "rpc" | "ssh" | "rex" | "cloud";
  readonly sshHost?: string;
  readonly rexHost?: string;
  readonly runId?: RunId;
  readonly cloudApiUrl?: string;
}

export interface SessionLeaseRecord {
  readonly session_id: SessionId;
  readonly state: LeaseState;
  /** Prior settled state recorded while `state === "handing_off"` so abort restores it exactly. */
  readonly prior_state?: SettledLeaseState;
  readonly generation: number;
  readonly lease_id: LeaseId | null;
  readonly op_token: string | null;
  readonly op_started_at: string | null;
  readonly from_host: string | null;
  readonly remote: LeaseRemoteRef | null;
  readonly handoff_head_sha: CommitSha | null;
  readonly handoff_fingerprint: string | null;
  readonly handoff_model?: SessionModelRef | null;
  readonly workspace_mode?: WorkspaceMode;
  /** The remote release whose files the last pull restored here; absent after a transcript-only pull. */
  readonly returned_lease_id?: LeaseId;
  readonly updated_at: string;
}

export interface LeaseStoreDocument {
  readonly version: typeof LEASE_STORE_VERSION;
  readonly sessions: Record<string, SessionLeaseRecord>;
}

export function createEmptyLeaseStore(): LeaseStoreDocument {
  return { version: LEASE_STORE_VERSION, sessions: {} };
}

export function createDefaultLocalLease(sessionId: SessionId, nowIso: string): SessionLeaseRecord {
  return {
    session_id: sessionId,
    state: "local_active",
    generation: 0,
    lease_id: null,
    op_token: null,
    op_started_at: null,
    from_host: null,
    remote: null,
    handoff_head_sha: null,
    handoff_fingerprint: null,
    updated_at: nowIso,
  };
}

function isInFlightExpired(record: SessionLeaseRecord, nowIso: string, timeoutMs: number): boolean {
  if (record.op_started_at === null) return true;
  const startedMs = Date.parse(record.op_started_at);
  const nowMs = Date.parse(nowIso);
  if (Number.isNaN(startedMs) || Number.isNaN(nowMs)) return true;
  return nowMs - startedMs > timeoutMs;
}

export function beginLocalHandoff(
  current: SessionLeaseRecord | undefined,
  input: {
    readonly sessionId: SessionId;
    readonly opToken: string;
    readonly nowIso: string;
    readonly force?: boolean;
    readonly inFlightTimeoutMs?: number;
  },
): SessionLeaseRecord {
  const base = current ?? createDefaultLocalLease(input.sessionId, input.nowIso);
  const timeoutMs = input.inFlightTimeoutMs ?? DEFAULT_IN_FLIGHT_TIMEOUT_MS;

  if (base.state === "handed_off" && !input.force) {
    throw new TeleportError(
      "lease_conflict",
      `Session ${input.sessionId} is already handed off to ${base.remote?.url ?? "remote"}. Pull first or pass --force.`,
      {
        sessionId: input.sessionId,
        ...(base.lease_id !== null ? { leaseId: base.lease_id } : {}),
        ...(base.remote !== null ? { remoteUrl: base.remote.url } : {}),
      },
    );
  }

  if (base.state === "handing_off" && !input.force && !isInFlightExpired(base, input.nowIso, timeoutMs)) {
    throw new TeleportError(
      "lease_in_flight",
      `Session ${input.sessionId} already has a handoff in flight.`,
      { sessionId: input.sessionId },
    );
  }

  const priorState: SettledLeaseState =
    base.state === "handing_off" ? (base.prior_state ?? "local_active") : base.state;

  return {
    ...base,
    state: "handing_off",
    prior_state: priorState,
    generation: base.generation + 1,
    op_token: input.opToken,
    op_started_at: input.nowIso,
    updated_at: input.nowIso,
  };
}

export function commitLocalHandoff(
  current: SessionLeaseRecord | undefined,
  input: {
    readonly sessionId: SessionId;
    readonly opToken: string;
    readonly leaseId: LeaseId;
    readonly fromHost: string;
    readonly remote: LeaseRemoteRef;
    readonly handoffHeadSha: CommitSha;
    readonly handoffFingerprint: string;
    readonly handoffModel?: SessionModelRef | null;
    readonly workspaceMode?: WorkspaceMode;
    readonly nowIso: string;
  },
): SessionLeaseRecord {
  if (current === undefined || current.state !== "handing_off" || current.op_token !== input.opToken) {
    throw new TeleportError(
      "lease_in_flight",
      `Cannot commit handoff for ${input.sessionId}: in-flight operation token mismatch.`,
      { sessionId: input.sessionId },
    );
  }
  return {
    session_id: input.sessionId,
    state: "handed_off",
    generation: current.generation + 1,
    lease_id: input.leaseId,
    op_token: null,
    op_started_at: null,
    from_host: input.fromHost,
    remote: input.remote,
    handoff_head_sha: input.handoffHeadSha,
    handoff_fingerprint: input.handoffFingerprint,
    ...(input.handoffModel != null ? { handoff_model: input.handoffModel } : {}),
    ...(input.workspaceMode !== undefined ? { workspace_mode: input.workspaceMode } : {}),
    updated_at: input.nowIso,
  };
}

export function abortLocalHandoff(
  current: SessionLeaseRecord | undefined,
  input: { readonly sessionId: SessionId; readonly opToken: string; readonly nowIso: string },
): SessionLeaseRecord | undefined {
  if (current === undefined || current.state !== "handing_off" || current.op_token !== input.opToken) {
    return current;
  }
  const { prior_state: priorState, ...rest } = current;
  return {
    ...rest,
    state: priorState ?? "local_active",
    generation: current.generation + 1,
    op_token: null,
    op_started_at: null,
    updated_at: input.nowIso,
  };
}

export function assertLocalCanWrite(current: SessionLeaseRecord | undefined, sessionId: string): void {
  if (current === undefined) return;
  if (current.state === "handed_off" || current.state === "released") {
    throw new TeleportError(
      "lease_handed_off",
      `Session ${sessionId} is ${current.state} (active writer is ${current.remote?.url ?? "another host"}). Run /teleport attach or /teleport pull before writing here.`,
      {
        sessionId,
        ...(current.lease_id !== null ? { leaseId: current.lease_id } : {}),
        ...(current.remote !== null ? { remoteUrl: current.remote.url } : {}),
      },
    );
  }
}

export function assertLocalCanPull(
  current: SessionLeaseRecord | undefined,
  input: { readonly sessionId: SessionId; readonly currentFingerprint: string; readonly force?: boolean },
): void {
  if (current === undefined || current.state !== "handed_off") {
    if (input.force) return;
    throw new TeleportError(
      "lease_not_handed_off",
      `Session ${input.sessionId} is not handed off locally (state: ${current?.state ?? "local_active"}). Pass --force to pull anyway.`,
      { sessionId: input.sessionId },
    );
  }
  if (
    !input.force &&
    current.workspace_mode !== "clean" &&
    current.handoff_fingerprint !== null &&
    current.handoff_fingerprint !== input.currentFingerprint
  ) {
    throw new TeleportError(
      "workspace_diverged",
      `Local workspace changed after session ${input.sessionId} was handed off. Commit/stash local edits or pass --force.`,
      { sessionId: input.sessionId, ...(current.lease_id !== null ? { leaseId: current.lease_id } : {}) },
    );
  }
}

export function reclaimLocalLease(
  current: SessionLeaseRecord | undefined,
  input: { readonly sessionId: SessionId; readonly leaseId?: LeaseId; readonly filesRestored?: boolean; readonly nowIso: string },
): SessionLeaseRecord {
  const generation = (current?.generation ?? 0) + 1;
  return {
    session_id: input.sessionId,
    state: "local_active",
    generation,
    lease_id: null,
    op_token: null,
    op_started_at: null,
    from_host: current?.from_host ?? null,
    remote: null,
    handoff_head_sha: null,
    handoff_fingerprint: null,
    ...(input.filesRestored === true && input.leaseId !== undefined ? { returned_lease_id: input.leaseId } : {}),
    updated_at: input.nowIso,
  };
}

export function acceptRemoteLease(
  current: SessionLeaseRecord | undefined,
  input: {
    readonly sessionId: SessionId;
    readonly leaseId: LeaseId;
    readonly fromHost: string;
    readonly nowIso: string;
    readonly force?: boolean;
  },
): SessionLeaseRecord {
  if (
    current !== undefined &&
    current.state === "remote_active" &&
    current.lease_id !== input.leaseId &&
    !input.force
  ) {
    throw new TeleportError(
      "lease_conflict",
      `Remote session ${input.sessionId} already holds an active lease (${current.lease_id ?? "unknown"}). Pass --force to supersede.`,
      { sessionId: input.sessionId, ...(current.lease_id !== null ? { leaseId: current.lease_id } : {}) },
    );
  }
  return {
    session_id: input.sessionId,
    state: "remote_active",
    generation: (current?.generation ?? 0) + 1,
    lease_id: input.leaseId,
    op_token: null,
    op_started_at: null,
    from_host: input.fromHost,
    remote: null,
    handoff_head_sha: null,
    handoff_fingerprint: null,
    updated_at: input.nowIso,
  };
}

export function releaseRemoteLease(
  current: SessionLeaseRecord | undefined,
  input: { readonly sessionId: SessionId; readonly leaseId: LeaseId; readonly fingerprint?: string; readonly nowIso: string },
): SessionLeaseRecord {
  return {
    session_id: input.sessionId,
    state: "released",
    generation: (current?.generation ?? 0) + 1,
    lease_id: input.leaseId,
    op_token: null,
    op_started_at: null,
    from_host: current?.from_host ?? null,
    remote: null,
    handoff_head_sha: null,
    handoff_fingerprint: input.fingerprint ?? null,
    updated_at: input.nowIso,
  };
}
