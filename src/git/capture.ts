import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  assertNoSecrets,
  isBinaryContent,
  packUntrackedFiles,
  resolveTeleportLimits,
  scanFilenameForSecrets,
  scanPatchAdditions,
  scanTextForSecrets,
  TeleportError,
  type CommitSha,
  type RejectedSecretItem,
  type RepoSnapshot,
  type TeleportLimits,
  type UntrackedFileInput,
} from "../core/index";
import { execGit } from "./exec";
import { computeWorkspaceFingerprint, inspectRepo, listUntrackedPaths } from "./inspect";

export interface CaptureWorkspaceOptions {
  readonly cwd: string;
  readonly baseSha?: CommitSha;
  readonly limits?: Partial<TeleportLimits>;
}

export interface CapturedWorkspace {
  readonly gitDir: string;
  readonly worktreeRoot: string;
  readonly repo: RepoSnapshot;
  readonly git_bundle: string | null;
  readonly worktree_patch: string;
  readonly staged_patch: string;
  readonly unstaged_patch: string;
  readonly untracked_archive: string | null;
  readonly fingerprint: string;
}

function assertPatchSize(patch: string, field: string, maxPatchBytes: number): void {
  const bytes = Buffer.byteLength(patch, "utf8");
  if (bytes > maxPatchBytes) {
    throw new TeleportError("size_limit_exceeded", `${field} exceeds maximum size of ${maxPatchBytes} bytes.`, {
      bytes,
      limitBytes: maxPatchBytes,
      reason: field,
    });
  }
}

async function createGitBundleBase64(
  worktreeRoot: string,
  gitDir: string,
  baseSha: CommitSha,
  headSha: CommitSha,
  maxGitBundleBytes: number,
): Promise<string | null> {
  if (baseSha === headSha) return null;

  const tmpDir = join(gitDir, "teleport-tmp");
  mkdirSync(tmpDir, { recursive: true });
  const bundlePath = join(tmpDir, `capture-${randomUUID()}.bundle`);

  try {
    await execGit(["bundle", "create", bundlePath, `${baseSha}..HEAD`], { cwd: worktreeRoot });
    const bytes = readFileSync(bundlePath);
    if (bytes.byteLength > maxGitBundleBytes) {
      throw new TeleportError(
        "size_limit_exceeded",
        `git bundle (${bytes.byteLength} bytes) exceeds maximum of ${maxGitBundleBytes} bytes.`,
        { bytes: bytes.byteLength, limitBytes: maxGitBundleBytes, reason: "git_bundle" },
      );
    }
    return bytes.toString("base64");
  } finally {
    rmSync(bundlePath, { force: true });
  }
}

export async function captureWorkspace(options: CaptureWorkspaceOptions): Promise<CapturedWorkspace> {
  const limits = resolveTeleportLimits(options.limits);
  const info = await inspectRepo(options.cwd, options.baseSha);

  const [worktreePatchRes, stagedPatchRes, unstagedPatchRes] = await Promise.all([
    execGit(["diff", "--binary", "HEAD"], { cwd: info.worktreeRoot }),
    execGit(["diff", "--cached", "--binary", "HEAD"], { cwd: info.worktreeRoot }),
    execGit(["diff", "--binary"], { cwd: info.worktreeRoot }),
  ]);

  const worktree_patch = worktreePatchRes.stdout;
  const staged_patch = stagedPatchRes.stdout;
  const unstaged_patch = unstagedPatchRes.stdout;

  assertPatchSize(worktree_patch, "worktree_patch", limits.maxPatchBytes);
  assertPatchSize(staged_patch, "staged_patch", limits.maxPatchBytes);
  assertPatchSize(unstaged_patch, "unstaged_patch", limits.maxPatchBytes);

  const secretFindings: RejectedSecretItem[] = [
    ...scanPatchAdditions(worktree_patch),
    ...scanPatchAdditions(staged_patch),
    ...scanPatchAdditions(unstaged_patch),
  ];

  const untrackedPaths = await listUntrackedPaths(info.worktreeRoot);
  const untrackedInputs: UntrackedFileInput[] = [];

  for (const relPath of untrackedPaths) {
    const absPath = join(info.worktreeRoot, relPath);
    const stat = lstatSync(absPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new TeleportError("unsafe_archive_entry", `Untracked non-regular file refused: ${relPath}`, {
        rejected: { unsafeEntries: [{ path: relPath, reason: "symlink or special file" }] },
      });
    }
    secretFindings.push(...scanFilenameForSecrets(relPath));
    const bytes = new Uint8Array(readFileSync(absPath));
    if (!isBinaryContent(bytes)) {
      secretFindings.push(...scanTextForSecrets(relPath, Buffer.from(bytes).toString("utf8")));
    }
    untrackedInputs.push({ path: relPath, bytes, mode: stat.mode & 0o777 });
  }

  // Fail closed on secrets before packing or creating git bundles
  assertNoSecrets(secretFindings);

  const untracked_archive = packUntrackedFiles(untrackedInputs, limits);
  const git_bundle = await createGitBundleBase64(
    info.worktreeRoot,
    info.gitDir,
    info.baseSha,
    info.headSha,
    limits.maxGitBundleBytes,
  );
  const fingerprint = await computeWorkspaceFingerprint(info.worktreeRoot);

  return {
    gitDir: info.gitDir,
    worktreeRoot: info.worktreeRoot,
    repo: {
      remote_url: info.remoteUrl,
      branch: info.branch,
      base_sha: info.baseSha,
      head_sha: info.headSha,
    },
    git_bundle,
    worktree_patch,
    staged_patch,
    unstaged_patch,
    untracked_archive,
    fingerprint,
  };
}
