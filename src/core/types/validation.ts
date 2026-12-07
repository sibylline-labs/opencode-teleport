import { TeleportError } from "../errors/teleport-error";
import {
  resolveTeleportLimits,
  TELEPORT_BUNDLE_VERSION,
  type LeaseMetadata,
  type RepoSnapshot,
  type SessionExportPayload,
  type TeleportBundleV1,
  type TeleportLimits,
} from "./bundle";
import { parseCommitSha, parseLeaseId, parseSessionId } from "./ids";

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertBase64WithinLimit(value: string, field: string, maxDecodedBytes: number): void {
  if (value.length === 0 || value.length % 4 !== 0 || !BASE64_RE.test(value)) {
    throw new TeleportError("invalid_bundle", `Invalid base64 encoding in ${field}.`);
  }
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  const decodedBytes = (value.length / 4) * 3 - padding;
  if (decodedBytes > maxDecodedBytes) {
    throw new TeleportError("size_limit_exceeded", `${field} exceeds maximum size of ${maxDecodedBytes} bytes.`, {
      bytes: decodedBytes,
      limitBytes: maxDecodedBytes,
      reason: field,
    });
  }
}

function parseRepoSnapshot(raw: unknown): RepoSnapshot {
  if (!isRecord(raw)) {
    throw new TeleportError("invalid_bundle", "Missing or invalid bundle.repo object.");
  }
  const remoteUrl = raw["remote_url"];
  if (remoteUrl !== null && typeof remoteUrl !== "string") {
    throw new TeleportError("invalid_bundle", "bundle.repo.remote_url must be string or null.");
  }
  const branch = raw["branch"];
  if (typeof branch !== "string" || branch.trim().length === 0 || branch.length > 255) {
    throw new TeleportError("invalid_bundle", "bundle.repo.branch must be a non-empty string.");
  }
  return {
    remote_url: remoteUrl,
    branch,
    base_sha: parseCommitSha(raw["base_sha"], "repo.base_sha"),
    head_sha: parseCommitSha(raw["head_sha"], "repo.head_sha"),
  };
}

function parseLeaseMetadata(raw: unknown): LeaseMetadata {
  if (!isRecord(raw)) {
    throw new TeleportError("invalid_bundle", "Missing or invalid bundle.lease object.");
  }
  const fromHost = raw["from_host"];
  if (typeof fromHost !== "string" || fromHost.trim().length === 0 || fromHost.length > 255) {
    throw new TeleportError("invalid_bundle", "bundle.lease.from_host must be a non-empty string.");
  }
  const issuedAt = raw["issued_at"];
  if (typeof issuedAt !== "string" || !ISO_TIMESTAMP_RE.test(issuedAt)) {
    throw new TeleportError("invalid_bundle", "bundle.lease.issued_at must be an ISO-8601 timestamp.");
  }
  return {
    lease_id: parseLeaseId(raw["lease_id"], "lease.lease_id"),
    from_host: fromHost,
    issued_at: issuedAt,
  };
}

export function parseSessionExportPayload(raw: unknown): SessionExportPayload {
  if (!isRecord(raw)) {
    throw new TeleportError("invalid_bundle", "Session payload must be an object with { info, messages }.");
  }
  const info = raw["info"];
  const messages = raw["messages"];
  if (!isRecord(info)) {
    throw new TeleportError("invalid_bundle", "Session payload missing info object.");
  }
  if (!Array.isArray(messages) || !messages.every(isRecord)) {
    throw new TeleportError("invalid_bundle", "Session payload missing messages array.");
  }
  const sessionId = parseSessionId(info["id"], "session.info.id");
  return {
    info: { ...info, id: sessionId },
    messages,
  };
}

function parseOptionalPatch(raw: unknown, field: string, maxPatchBytes: number): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new TeleportError("invalid_bundle", `bundle.${field} must be a string when present.`);
  }
  const bytes = Buffer.byteLength(raw, "utf8");
  if (bytes > maxPatchBytes) {
    throw new TeleportError("size_limit_exceeded", `${field} exceeds maximum size of ${maxPatchBytes} bytes.`, {
      bytes,
      limitBytes: maxPatchBytes,
      reason: field,
    });
  }
  return raw;
}

export function parseTeleportBundle(
  input: unknown,
  limitOverrides?: Partial<TeleportLimits>,
): TeleportBundleV1 {
  if (!isRecord(input)) {
    throw new TeleportError("invalid_bundle", "Bundle payload must be a JSON object.");
  }
  if (input["version"] !== TELEPORT_BUNDLE_VERSION) {
    throw new TeleportError(
      "invalid_bundle",
      `Unsupported bundle version: expected ${TELEPORT_BUNDLE_VERSION}.`,
    );
  }

  const limits = resolveTeleportLimits(limitOverrides);
  const repo = parseRepoSnapshot(input["repo"]);
  const lease = parseLeaseMetadata(input["lease"]);
  const session = parseSessionExportPayload(input["session"]);

  const gitBundle = input["git_bundle"];
  if (gitBundle !== null && typeof gitBundle !== "string") {
    throw new TeleportError("invalid_bundle", "bundle.git_bundle must be base64 string or null.");
  }
  if (repo.base_sha !== repo.head_sha && gitBundle === null) {
    throw new TeleportError(
      "invalid_bundle",
      "bundle.git_bundle is required when repo.base_sha differs from repo.head_sha.",
    );
  }
  if (typeof gitBundle === "string") {
    assertBase64WithinLimit(gitBundle, "git_bundle", limits.maxGitBundleBytes);
  }

  const worktreePatch = input["worktree_patch"];
  if (typeof worktreePatch !== "string") {
    throw new TeleportError("invalid_bundle", "bundle.worktree_patch must be a string.");
  }
  const patchBytes = Buffer.byteLength(worktreePatch, "utf8");
  if (patchBytes > limits.maxPatchBytes) {
    throw new TeleportError(
      "size_limit_exceeded",
      `worktree_patch exceeds maximum size of ${limits.maxPatchBytes} bytes.`,
      { bytes: patchBytes, limitBytes: limits.maxPatchBytes, reason: "worktree_patch" },
    );
  }

  const stagedPatch = parseOptionalPatch(input["staged_patch"], "staged_patch", limits.maxPatchBytes);
  const unstagedPatch = parseOptionalPatch(input["unstaged_patch"], "unstaged_patch", limits.maxPatchBytes);

  const untrackedArchive = input["untracked_archive"];
  if (untrackedArchive !== null && typeof untrackedArchive !== "string") {
    throw new TeleportError("invalid_bundle", "bundle.untracked_archive must be base64 string or null.");
  }
  if (typeof untrackedArchive === "string") {
    assertBase64WithinLimit(untrackedArchive, "untracked_archive", limits.maxUntrackedTotalBytes);
  }

  return {
    version: TELEPORT_BUNDLE_VERSION,
    repo,
    git_bundle: gitBundle,
    worktree_patch: worktreePatch,
    ...(stagedPatch !== undefined ? { staged_patch: stagedPatch } : {}),
    ...(unstagedPatch !== undefined ? { unstaged_patch: unstagedPatch } : {}),
    untracked_archive: untrackedArchive,
    session,
    lease,
  };
}
