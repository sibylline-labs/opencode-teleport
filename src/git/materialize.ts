import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  assertNoSecrets,
  isTeleportError,
  resolveTeleportLimits,
  scanFilenameForSecrets,
  scanTextForSecrets,
  TeleportError,
  unpackUntrackedArchive,
  type CommitSha,
  type RejectedSecretItem,
  type TarEntry,
  type TeleportBundleV1,
  type TeleportLimits,
} from "../core/index";
import { fingerprintWorkspace } from "./capture";
import { execGit } from "./exec";
import { inspectRepo, listUntrackedPaths } from "./inspect";

export interface MaterializeWorkspaceOptions {
  readonly cwd: string;
  readonly bundle: TeleportBundleV1;
  readonly limits?: Partial<TeleportLimits>;
}

export interface MaterializedWorkspace {
  readonly gitDir: string;
  readonly worktreeRoot: string;
  readonly branch: string;
  readonly headSha: CommitSha;
  readonly fingerprint: string;
}

interface RollbackSnapshot {
  readonly branch: string;
  readonly headSha: CommitSha;
  readonly stagedPatchBytes: Uint8Array;
  readonly unstagedPatchBytes: Uint8Array;
  readonly untracked: readonly TarEntry[];
}

async function captureRollbackSnapshot(worktreeRoot: string): Promise<RollbackSnapshot> {
  const info = await inspectRepo(worktreeRoot);
  const stagedPatchBytes = (
    await execGit(["diff", "--cached", "--binary", "--no-color", "--no-ext-diff", "--no-textconv", "HEAD"], {
      cwd: worktreeRoot,
    })
  ).stdoutBytes;
  const unstagedPatchBytes = (
    await execGit(["diff", "--binary", "--no-color", "--no-ext-diff", "--no-textconv"], { cwd: worktreeRoot })
  ).stdoutBytes;
  const untrackedPaths = await listUntrackedPaths(worktreeRoot);
  const untracked: TarEntry[] = [];
  for (const relPath of untrackedPaths) {
    const absPath = join(worktreeRoot, relPath);
    const stat = lstatSync(absPath);
    if (stat.isFile()) {
      untracked.push({
        path: relPath,
        content: new Uint8Array(readFileSync(absPath)),
        mode: stat.mode & 0o777,
      });
    }
  }
  return { branch: info.branch, headSha: info.headSha, stagedPatchBytes, unstagedPatchBytes, untracked };
}

function writeEntries(worktreeRoot: string, entries: readonly TarEntry[]): void {
  for (const entry of entries) {
    const targetPath = join(worktreeRoot, entry.path);
    mkdirSync(dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, entry.content);
    chmodSync(targetPath, entry.mode);
  }
}

async function restoreRollbackSnapshot(worktreeRoot: string, snap: RollbackSnapshot): Promise<void> {
  await execGit(["reset", "--hard", "HEAD"], { cwd: worktreeRoot, allowNonZero: true });
  await execGit(["clean", "-fd"], { cwd: worktreeRoot, allowNonZero: true });
  if (snap.branch === "HEAD") {
    await execGit(["checkout", "-f", "--detach", snap.headSha], { cwd: worktreeRoot, allowNonZero: true });
  } else {
    await execGit(["checkout", "-f", "-B", snap.branch, snap.headSha], { cwd: worktreeRoot, allowNonZero: true });
  }
  await execGit(["reset", "--hard", snap.headSha], { cwd: worktreeRoot, allowNonZero: true });
  await execGit(["clean", "-fd"], { cwd: worktreeRoot, allowNonZero: true });
  if (snap.stagedPatchBytes.byteLength > 0) {
    await execGit(["apply", "--index", "--binary", "--whitespace=nowarn"], {
      cwd: worktreeRoot,
      stdin: snap.stagedPatchBytes,
      allowNonZero: true,
    });
  }
  if (snap.unstagedPatchBytes.byteLength > 0) {
    await execGit(["apply", "--binary", "--whitespace=nowarn"], {
      cwd: worktreeRoot,
      stdin: snap.unstagedPatchBytes,
      allowNonZero: true,
    });
  }
  writeEntries(worktreeRoot, snap.untracked);
}

async function unbundleIntoRepo(
  worktreeRoot: string,
  gitDir: string,
  base64Bundle: string,
  expectedHeadSha: CommitSha,
): Promise<void> {
  const tmpDir = join(gitDir, "teleport-tmp");
  mkdirSync(tmpDir, { recursive: true });
  const nonce = randomUUID();
  const bundlePath = join(tmpDir, `incoming-${nonce}.bundle`);
  const tempRef = `refs/teleport/incoming/${nonce}`;

  try {
    writeFileSync(bundlePath, Buffer.from(base64Bundle, "base64"));
    await execGit(["bundle", "verify", bundlePath], { cwd: worktreeRoot });
    await execGit(["fetch", bundlePath, `HEAD:${tempRef}`], { cwd: worktreeRoot });
    const fetchedSha = (await execGit(["rev-parse", tempRef], { cwd: worktreeRoot })).stdout.trim();
    if (fetchedSha !== expectedHeadSha) {
      throw new TeleportError(
        "invalid_bundle",
        `Unbundled HEAD (${fetchedSha}) does not match repo.head_sha (${expectedHeadSha}).`,
      );
    }
  } finally {
    await execGit(["update-ref", "-d", tempRef], { cwd: worktreeRoot, allowNonZero: true });
    rmSync(bundlePath, { force: true });
  }
}

export async function materializeWorkspace(options: MaterializeWorkspaceOptions): Promise<MaterializedWorkspace> {
  const limits = resolveTeleportLimits(options.limits);
  const { bundle } = options;
  const info = await inspectRepo(options.cwd);

  // Verify base_sha exists in target repo before mutating anything
  const baseCheck = await execGit(["cat-file", "-e", `${bundle.repo.base_sha}^{commit}`], {
    cwd: info.worktreeRoot,
    allowNonZero: true,
  });
  if (baseCheck.exitCode !== 0) {
    throw new TeleportError(
      "git_error",
      `Target repository does not contain base_sha ${bundle.repo.base_sha}. Ensure both clones share git history (run 'git fetch origin' and retry if base_sha is on your remote).`,
      { path: info.worktreeRoot },
    );
  }

  // Validate and secret-scan incoming untracked archive BEFORE touching target worktree
  const untrackedEntries = unpackUntrackedArchive(bundle.untracked_archive, limits);
  const incomingSecrets: RejectedSecretItem[] = [];
  for (const entry of untrackedEntries) {
    incomingSecrets.push(...scanFilenameForSecrets(entry.path));
    incomingSecrets.push(...scanTextForSecrets(entry.path, Buffer.from(entry.content).toString("utf8")));
  }
  assertNoSecrets(incomingSecrets);

  const rollback = await captureRollbackSnapshot(info.worktreeRoot);

  try {
    if (bundle.git_bundle !== null) {
      await unbundleIntoRepo(info.worktreeRoot, info.gitDir, bundle.git_bundle, bundle.repo.head_sha);
    } else {
      const headCheck = await execGit(["cat-file", "-e", `${bundle.repo.head_sha}^{commit}`], {
        cwd: info.worktreeRoot,
        allowNonZero: true,
      });
      if (headCheck.exitCode !== 0) {
        throw new TeleportError("git_error", `Target repository missing commit ${bundle.repo.head_sha}.`);
      }
    }

    // Clear pre-handoff dirty tracked/untracked state (already captured in rollback)
    // so checkout never aborts when incoming commits touch those paths.
    await execGit(["reset", "--hard", "HEAD"], { cwd: info.worktreeRoot });
    await execGit(["clean", "-fd"], { cwd: info.worktreeRoot });

    if (bundle.repo.branch === "HEAD") {
      await execGit(["checkout", "-f", "--detach", bundle.repo.head_sha], { cwd: info.worktreeRoot });
    } else {
      await execGit(["checkout", "-f", "-B", bundle.repo.branch, bundle.repo.head_sha], { cwd: info.worktreeRoot });
    }
    await execGit(["reset", "--hard", bundle.repo.head_sha], { cwd: info.worktreeRoot });
    await execGit(["clean", "-fd"], { cwd: info.worktreeRoot });

    if (bundle.staged_patch !== undefined && bundle.unstaged_patch !== undefined) {
      if (bundle.staged_patch.length > 0) {
        const res = await execGit(["apply", "--index", "--binary", "--whitespace=nowarn"], {
          cwd: info.worktreeRoot,
          stdin: bundle.staged_patch,
          allowNonZero: true,
        });
        if (res.exitCode !== 0) {
          throw new TeleportError("patch_apply_failed", `Failed to apply staged patch: ${res.stderr.trim()}`);
        }
      }
      if (bundle.unstaged_patch.length > 0) {
        const res = await execGit(["apply", "--binary", "--whitespace=nowarn"], {
          cwd: info.worktreeRoot,
          stdin: bundle.unstaged_patch,
          allowNonZero: true,
        });
        if (res.exitCode !== 0) {
          throw new TeleportError("patch_apply_failed", `Failed to apply unstaged patch: ${res.stderr.trim()}`);
        }
      }
    } else if (bundle.worktree_patch.length > 0) {
      const res = await execGit(["apply", "--binary", "--whitespace=nowarn"], {
        cwd: info.worktreeRoot,
        stdin: bundle.worktree_patch,
        allowNonZero: true,
      });
      if (res.exitCode !== 0) {
        throw new TeleportError("patch_apply_failed", `Failed to apply worktree patch: ${res.stderr.trim()}`);
      }
    }

    writeEntries(info.worktreeRoot, untrackedEntries);
    const fingerprint = await fingerprintWorkspace(info.worktreeRoot);

    return {
      gitDir: info.gitDir,
      worktreeRoot: info.worktreeRoot,
      branch: bundle.repo.branch,
      headSha: bundle.repo.head_sha,
      fingerprint,
    };
  } catch (err) {
    await restoreRollbackSnapshot(info.worktreeRoot, rollback);
    if (isTeleportError(err)) throw err;
    throw new TeleportError("patch_apply_failed", "Materializing workspace failed; target worktree rolled back.");
  }
}
