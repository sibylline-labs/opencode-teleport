import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  assertNoSecrets, hasTokenInUrlPath, isBinaryContent, packUntrackedFiles, redactSecretPath, resolveTeleportLimits,
  scanFilenameForSecrets, scanTextForSecrets, TeleportError,
  type CommitSha, type RejectedSecretItem, type RepoSnapshot, type TeleportLimits,
  type UntrackedFileInput,
} from "../core/index";
import { attributesPath, withCaptureLock } from "./capture-lock";
import { execGit } from "./exec";
import { computeWorkspaceFingerprint, inspectRepo, listUntrackedPaths, resolveDefaultOriginBranch } from "./inspect";
import { DIFF_BASE_ARGS, scanSentPatch, scanUnpushedCommits } from "./secret-scan";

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

async function recaptureNonUtf8Patches(
  worktreeRoot: string,
  headSha: CommitSha,
  needs: { readonly worktree: boolean; readonly staged: boolean; readonly unstaged: boolean },
): Promise<{ readonly worktree?: string; readonly staged?: string; readonly unstaged?: string }> {
  const attrsPath = await attributesPath(worktreeRoot);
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
      needs.worktree ? execGit([...DIFF_BASE_ARGS, headSha], { cwd: worktreeRoot }) : Promise.resolve(null),
      needs.staged ? execGit([...DIFF_BASE_ARGS, "--cached", headSha], { cwd: worktreeRoot }) : Promise.resolve(null),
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

function headMoved(worktreeRoot: string): TeleportError {
  return new TeleportError("git_error", "HEAD moved while it was being captured; retry.", { path: worktreeRoot });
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
    if (heads !== `${headSha} HEAD`) throw headMoved(worktreeRoot);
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

/** Captures a workspace, one at a time per repository (see `withCaptureLock`). */
export function captureWorkspace(options: CaptureWorkspaceOptions): Promise<CapturedWorkspace> {
  return withCaptureLock(options.cwd, () => captureLocked(options));
}

/** The fingerprint a capture records, taken with no capture changing how git shows diffs. */
export function fingerprintWorkspace(cwd: string): Promise<string> {
  return withCaptureLock(cwd, () => computeWorkspaceFingerprint(cwd));
}

async function captureLocked(options: CaptureWorkspaceOptions): Promise<CapturedWorkspace> {
  const limits = resolveTeleportLimits(options.limits);
  const info = await inspectRepo(options.cwd, options.baseSha);
  const remoteUrl = info.remoteUrl ?? "";
  assertNoSecrets([
    ...scanTextForSecrets("branch name", info.branch),
    ...scanTextForSecrets("origin URL", remoteUrl),
    ...(hasTokenInUrlPath(remoteUrl)
      ? [{ path: "origin URL", ruleId: "high-entropy-secret", reason: "Token-like text detected in the URL path" }]
      : []),
  ]);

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

  // Against the commit that is scanned and sent, not whatever HEAD names by now
  const [worktreePatchRes, stagedPatchRes, unstagedPatchRes] = await Promise.all([
    execGit([...DIFF_BASE_ARGS, info.headSha], { cwd: info.worktreeRoot }),
    execGit([...DIFF_BASE_ARGS, "--cached", info.headSha], { cwd: info.worktreeRoot }),
    execGit([...DIFF_BASE_ARGS], { cwd: info.worktreeRoot }),
  ]);

  let worktree_patch = decodeStrictUtf8(worktreePatchRes.stdoutBytes);
  let staged_patch = decodeStrictUtf8(stagedPatchRes.stdoutBytes);
  let unstaged_patch = decodeStrictUtf8(unstagedPatchRes.stdoutBytes);

  if (worktree_patch === null || staged_patch === null || unstaged_patch === null) {
    const recaptured = await recaptureNonUtf8Patches(info.worktreeRoot, info.headSha, {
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
    ...(await scanSentPatch(info.worktreeRoot, [info.headSha], worktree_patch)),
    ...(await scanSentPatch(info.worktreeRoot, ["--cached", info.headSha], staged_patch)),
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
  const head = (await execGit(["rev-parse", "HEAD"], { cwd: info.worktreeRoot })).stdout.trim();
  if (head !== info.headSha) throw headMoved(info.worktreeRoot);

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
