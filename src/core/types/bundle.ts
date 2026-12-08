import type { CommitSha, LeaseId, SessionId } from "./ids";

export const TELEPORT_BUNDLE_VERSION = "teleport-bundle@1" as const;

export const DEFAULT_MAX_GIT_BUNDLE_BYTES = 25 * 1024 * 1024;
export const DEFAULT_MAX_UNTRACKED_TOTAL_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_UNTRACKED_FILE_BYTES = 5 * 1024 * 1024;
export const DEFAULT_MAX_PATCH_BYTES = 10 * 1024 * 1024;
export const DEFAULT_CLOUD_BODY_MAX_BYTES = 16 * 1024 * 1024;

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

export interface SessionExportInfo {
  readonly id: SessionId;
  readonly [key: string]: unknown;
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
