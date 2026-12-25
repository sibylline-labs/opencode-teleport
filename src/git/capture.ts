import { randomUUID } from "node:crypto";
import {
  closeSync, constants, existsSync, lstatSync, mkdirSync, openSync,
  readFileSync, rmSync, statSync, writeFileSync, writeSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import {
  assertNoSecrets, isBinaryContent, packUntrackedFiles, redactSecretPath, resolveTeleportLimits,
  scanFilenameForSecrets, scanTextForSecrets, TeleportError,
  type CommitSha, type RejectedSecretItem, type RepoSnapshot, type TeleportLimits,
  type UntrackedFileInput,
} from "../core/index";
import { execGit } from "./exec";
import { computeWorkspaceFingerprint, inspectRepo, listUntrackedPaths, resolveDefaultOriginBranch } from "./inspect";
import { DIFF_BASE_ARGS, scanSentPatch, scanUnpushedCommits } from "./secret-scan";

const ATTRS_LOCK_FILENAME = "teleport-attrs.lock";
const ATTRS_LOCK_RETRY_MS = 25;
const ATTRS_LOCK_TIMEOUT_MS = 3000;
const ATTRS_STALE_LOCK_AGE_MS = 30_000;

export interface CaptureWorkspaceOptions {
  readonly cwd: string;
  readonly baseSha?: CommitSha;
  readonly clean?: boolean;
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

function decodeStrictUtf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

async function acquireAttrsLock(gitDir: string): Promise<() => void> {
  const lockPath = join(gitDir, ATTRS_LOCK_FILENAME);
  const deadline = Date.now() + ATTRS_LOCK_TIMEOUT_MS;
  while (true) {
    try {
      const fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), undefined, "utf8");
      } finally {
        closeSync(fd);
      }
      return () => {
        rmSync(lockPath, { force: true });
      };
    } catch (err) {
      if ((err as { code?: string }).code !== "EEXIST") {
        throw new TeleportError("git_error", `Unable to acquire attributes lock at ${lockPath}.`, { path: lockPath });
      }
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > ATTRS_STALE_LOCK_AGE_MS) {
          rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new TeleportError("git_error", "Timed out waiting for temporary git attributes lock.", { path: lockPath });
      }
      await Bun.sleep(ATTRS_LOCK_RETRY_MS);
    }
  }
}

async function recaptureNonUtf8Patches(
  worktreeRoot: string,
  gitDir: string,
  needs: { readonly worktree: boolean; readonly staged: boolean; readonly unstaged: boolean },
): Promise<{ readonly worktree?: string; readonly staged?: string; readonly unstaged?: string }> {
  const relAttrs = (await execGit(["rev-parse", "--git-path", "info/attributes"], { cwd: worktreeRoot })).stdout.trim();
  const attrsPath = isAbsolute(relAttrs) ? relAttrs : join(worktreeRoot, relAttrs);
  const release = await acquireAttrsLock(gitDir);
  const existed = existsSync(attrsPath);
  const originalBytes = existed ? new Uint8Array(readFileSync(attrsPath)) : null;

  try {
    mkdirSync(dirname(attrsPath), { recursive: true });
    const ruleBytes = Buffer.from(
      originalBytes !== null && originalBytes.byteLength > 0 && originalBytes[originalBytes.byteLength - 1] !== 0x0a
        ? "\n* -diff\n"
        : "* -diff\n",
      "utf8",
    );
    const merged = originalBytes !== null ? Buffer.concat([originalBytes, ruleBytes]) : ruleBytes;
    writeFileSync(attrsPath, merged);

    const [worktreeRes, stagedRes, unstagedRes] = await Promise.all([
      needs.worktree ? execGit([...DIFF_BASE_ARGS, "HEAD"], { cwd: worktreeRoot }) : Promise.resolve(null),
      needs.staged ? execGit([...DIFF_BASE_ARGS, "--cached", "HEAD"], { cwd: worktreeRoot }) : Promise.resolve(null),
      needs.unstaged ? execGit([...DIFF_BASE_ARGS], { cwd: worktreeRoot }) : Promise.resolve(null),
    ]);

    const decodeOrThrow = (bytes: Uint8Array, field: string): string => {
      const text = decodeStrictUtf8(bytes);
      if (text === null) {
        throw new TeleportError("git_error", `Unable to encode ${field} as valid UTF-8 binary patch.`, {
          path: worktreeRoot,
          reason: field,
        });
      }
      return text;
    };

    return {
      ...(worktreeRes !== null ? { worktree: decodeOrThrow(worktreeRes.stdoutBytes, "worktree_patch") } : {}),
      ...(stagedRes !== null ? { staged: decodeOrThrow(stagedRes.stdoutBytes, "staged_patch") } : {}),
      ...(unstagedRes !== null ? { unstaged: decodeOrThrow(unstagedRes.stdoutBytes, "unstaged_patch") } : {}),
    };
  } finally {
    if (existed && originalBytes !== null) {
      writeFileSync(attrsPath, originalBytes);
    } else {
      rmSync(attrsPath, { force: true });
    }
    release();
  }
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
    // Only the commits up to headSha were scanned
    const heads = (await execGit(["bundle", "list-heads", bundlePath], { cwd: worktreeRoot })).stdout.trim();
    if (heads !== `${headSha} HEAD`) {
      throw new TeleportError("git_error", "HEAD moved while it was being captured; retry.", { path: worktreeRoot });
    }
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
  assertNoSecrets(scanTextForSecrets("origin URL", info.remoteUrl ?? ""));

  if (options.clean) {
    const originDefault = await resolveDefaultOriginBranch(info.worktreeRoot);
    const branch =
      info.branch !== "HEAD" ? info.branch : (originDefault?.branch ?? "main");
    const cleanSha =
      info.branch === "HEAD" && originDefault !== null ? originDefault.sha : info.baseSha;
    const fingerprint = await computeWorkspaceFingerprint(info.worktreeRoot);
    return {
      gitDir: info.gitDir,
      worktreeRoot: info.worktreeRoot,
      repo: {
        remote_url: info.remoteUrl,
        branch,
        base_sha: cleanSha,
        head_sha: cleanSha,
      },
      git_bundle: null,
      worktree_patch: "",
      staged_patch: "",
      unstaged_patch: "",
      untracked_archive: null,
      fingerprint,
    };
  }

  const [worktreePatchRes, stagedPatchRes, unstagedPatchRes] = await Promise.all([
    execGit([...DIFF_BASE_ARGS, "HEAD"], { cwd: info.worktreeRoot }),
    execGit([...DIFF_BASE_ARGS, "--cached", "HEAD"], { cwd: info.worktreeRoot }),
    execGit([...DIFF_BASE_ARGS], { cwd: info.worktreeRoot }),
  ]);

  let worktree_patch = decodeStrictUtf8(worktreePatchRes.stdoutBytes);
  let staged_patch = decodeStrictUtf8(stagedPatchRes.stdoutBytes);
  let unstaged_patch = decodeStrictUtf8(unstagedPatchRes.stdoutBytes);

  if (worktree_patch === null || staged_patch === null || unstaged_patch === null) {
    const recaptured = await recaptureNonUtf8Patches(info.worktreeRoot, info.gitDir, {
      worktree: worktree_patch === null,
      staged: staged_patch === null,
      unstaged: unstaged_patch === null,
    });
    worktree_patch ??= recaptured.worktree!;
    staged_patch ??= recaptured.staged!;
    unstaged_patch ??= recaptured.unstaged!;
  }

  assertPatchSize(worktree_patch, "worktree_patch", limits.maxPatchBytes);
  assertPatchSize(staged_patch, "staged_patch", limits.maxPatchBytes);
  assertPatchSize(unstaged_patch, "unstaged_patch", limits.maxPatchBytes);

  const secretFindings: RejectedSecretItem[] = [
    ...(await scanSentPatch(info.worktreeRoot, ["HEAD"], worktree_patch)),
    ...(await scanSentPatch(info.worktreeRoot, ["--cached", "HEAD"], staged_patch)),
    ...(await scanSentPatch(info.worktreeRoot, [], unstaged_patch)),
    ...(await scanUnpushedCommits(info.worktreeRoot, info.headSha)),
  ];

  const untrackedPaths = await listUntrackedPaths(info.worktreeRoot);
  const untrackedInputs: UntrackedFileInput[] = [];

  for (const relPath of untrackedPaths) {
    const absPath = join(info.worktreeRoot, relPath);
    const stat = lstatSync(absPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      const shown = redactSecretPath(relPath);
      throw new TeleportError("unsafe_archive_entry", `Untracked non-regular file refused: ${shown}`, {
        rejected: { unsafeEntries: [{ path: shown, reason: "symlink or special file" }] },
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
