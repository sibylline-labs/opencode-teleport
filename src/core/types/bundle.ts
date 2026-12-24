import type { CommitSha, LeaseId, SessionId } from "./ids";

export const TELEPORT_BUNDLE_VERSION = "teleport-bundle@1" as const;

export const DEFAULT_MAX_GIT_BUNDLE_BYTES = 25 * 1024 * 1024;
export const DEFAULT_MAX_UNTRACKED_TOTAL_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_UNTRACKED_FILE_BYTES = 5 * 1024 * 1024;
export const DEFAULT_MAX_PATCH_BYTES = 10 * 1024 * 1024;
export const DEFAULT_CLOUD_BODY_MAX_BYTES = 16 * 1024 * 1024;
/** What the cloud lets one teleported run spend, in USD. */
export const CLOUD_RUN_BUDGET_USD = 5;

export interface TeleportLimits {
  readonly maxGitBundleBytes: number;
  readonly maxUntrackedTotalBytes: number;
  readonly maxUntrackedFileBytes: number;
  readonly maxPatchBytes: number;
}

export const DEFAULT_TELEPORT_LIMITS: TeleportLimits = {
  maxGitBundleBytes: DEFAULT_MAX_GIT_BUNDLE_BYTES,
  maxUntrackedTotalBytes: DEFAULT_MAX_UNTRACKED_TOTAL_BYTES,
  maxUntrackedFileBytes: DEFAULT_MAX_UNTRACKED_FILE_BYTES,
  maxPatchBytes: DEFAULT_MAX_PATCH_BYTES,
};

export interface RepoSnapshot {
  readonly remote_url: string | null;
  readonly branch: string;
  readonly base_sha: CommitSha;
  readonly head_sha: CommitSha;
}

export interface LeaseMetadata {
  readonly lease_id: LeaseId;
  readonly from_host: string;
  readonly issued_at: string;
}

export interface SessionModelRef {
  readonly id: string;
  readonly providerID: string;
  readonly variant?: string;
}

export interface SessionExportInfo {
  readonly id: SessionId;
  readonly [key: string]: unknown;
}

export function extractSessionModel(info: SessionExportInfo): SessionModelRef | null {
  const raw = info["model"];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec["id"] !== "string" || rec["id"].length === 0) return null;
  if (typeof rec["providerID"] !== "string" || rec["providerID"].length === 0) return null;
  return {
    id: rec["id"],
    providerID: rec["providerID"],
    ...(typeof rec["variant"] === "string" && rec["variant"].length > 0 ? { variant: rec["variant"] } : {}),
  };
}

/** Restore the pre-handoff local provider when cloud remapped the provider for the same model id. */
export function resolveRestoredModel(
  prior: SessionModelRef | null | undefined,
  imported: SessionModelRef | null,
): SessionModelRef | null {
  if (prior == null || imported == null) return null;
  if (imported.id !== prior.id || imported.providerID === prior.providerID) return null;
  const variant = imported.variant ?? prior.variant;
  return {
    id: prior.id,
    providerID: prior.providerID,
    ...(variant !== undefined ? { variant } : {}),
  };
}

export interface SessionExportPayload {
  readonly info: SessionExportInfo;
  readonly messages: readonly Record<string, unknown>[];
}

export interface TeleportBundleV1 {
  readonly version: typeof TELEPORT_BUNDLE_VERSION;
  readonly repo: RepoSnapshot;
  readonly git_bundle: string | null;
  readonly worktree_patch: string;
  readonly staged_patch?: string;
  readonly unstaged_patch?: string;
  readonly untracked_archive: string | null;
  readonly session: SessionExportPayload;
  readonly lease: LeaseMetadata;
}

export function resolveTeleportLimits(overrides?: Partial<TeleportLimits>): TeleportLimits {
  return {
    maxGitBundleBytes: overrides?.maxGitBundleBytes ?? DEFAULT_MAX_GIT_BUNDLE_BYTES,
    maxUntrackedTotalBytes: overrides?.maxUntrackedTotalBytes ?? DEFAULT_MAX_UNTRACKED_TOTAL_BYTES,
    maxUntrackedFileBytes: overrides?.maxUntrackedFileBytes ?? DEFAULT_MAX_UNTRACKED_FILE_BYTES,
    maxPatchBytes: overrides?.maxPatchBytes ?? DEFAULT_MAX_PATCH_BYTES,
  };
}
