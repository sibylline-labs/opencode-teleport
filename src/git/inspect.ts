import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseCommitSha, stripUrlCredentials, TeleportError, type CommitSha } from "../core/index";
import { execGit } from "./exec";

export interface GitRepoInspection {
  readonly gitDir: string;
  readonly worktreeRoot: string;
  readonly branch: string;
  readonly headSha: CommitSha;
  readonly baseSha: CommitSha;
  /** The origin URL git resolves, without credentials. */
  readonly remoteUrl: string | null;
  readonly porcelainStatus: string;
}

async function tryMergeBase(cwd: string, ref: string): Promise<CommitSha | null> {
  const check = await execGit(["rev-parse", "--verify", "--quiet", ref], { cwd, allowNonZero: true });
  if (check.exitCode !== 0) return null;
  const mb = await execGit(["merge-base", "HEAD", ref], { cwd, allowNonZero: true });
  if (mb.exitCode !== 0) return null;
  const sha = mb.stdout.trim();
  return sha.length === 40 ? parseCommitSha(sha, "base_sha") : null;
}

/**
 * The commit a bundle starts from. An explicit base is what the receiver says it has. Otherwise it is
 * a commit a remote-tracking ref holds, or the root commit when no remote shares history with HEAD.
 */
async function resolveBaseSha(cwd: string, headSha: CommitSha, explicitBaseSha?: CommitSha): Promise<CommitSha> {
  if (explicitBaseSha !== undefined) {
    const check = await execGit(["cat-file", "-e", `${explicitBaseSha}^{commit}`], { cwd, allowNonZero: true });
    if (check.exitCode !== 0) {
      throw new TeleportError("git_error", `Explicit base_sha ${explicitBaseSha} does not exist in repository.`);
    }
    return explicitBaseSha;
  }

  const candidates = ["refs/remotes/origin/HEAD", "refs/remotes/origin/main", "refs/remotes/origin/master"];
  const upstream = await execGit(["rev-parse", "--symbolic-full-name", "@{upstream}"], { cwd, allowNonZero: true });
  // The upstream can be a local branch, which says nothing about what a remote has
  if (upstream.exitCode === 0 && upstream.stdout.startsWith("refs/remotes/")) candidates.unshift(upstream.stdout.trim());
  for (const candidate of candidates) {
    const mb = await tryMergeBase(cwd, candidate);
    if (mb !== null) return mb;
  }

  // Unpushed commits, then the pushed ones they build on, marked "-"; nothing at all when HEAD is pushed
  const unpushed = (await execGit(["rev-list", "--boundary", headSha, "--not", "--remotes"], { cwd })).stdout.trim();
  if (unpushed === "") return headSha;
  const pushed = unpushed.split("\n").find((line) => line.startsWith("-"));
  if (pushed !== undefined) return parseCommitSha(pushed.slice(1), "base_sha");

  const roots = await execGit(["rev-list", "--max-parents=0", "HEAD"], { cwd });
  const rootLines = roots.stdout.trim().split("\n").filter((l) => l.length === 40);
  const rootSha = rootLines[rootLines.length - 1];
  if (rootSha === undefined) {
    throw new TeleportError("git_error", "Repository has no commits; create an initial commit before teleporting.");
  }
  return parseCommitSha(rootSha, "base_sha");
}

export async function resolveDefaultOriginBranch(
  cwd: string,
): Promise<{ readonly branch: string; readonly sha: CommitSha } | null> {
  const sym = await execGit(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], { cwd, allowNonZero: true });
  const candidates: string[] = [];
  if (sym.exitCode === 0 && sym.stdout.trim().startsWith("origin/")) {
    candidates.push(sym.stdout.trim().slice("origin/".length));
  }
  candidates.push("main", "master");
  for (const branch of candidates) {
    const rev = await execGit(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}^{commit}`], {
      cwd,
      allowNonZero: true,
    });
    const sha = rev.stdout.trim();
    if (rev.exitCode === 0 && sha.length === 40) {
      return { branch, sha: parseCommitSha(sha, "base_sha") };
    }
  }
  return null;
}

export async function listUntrackedPaths(cwd: string): Promise<string[]> {
  const res = await execGit(["ls-files", "--others", "--exclude-standard", "-z"], { cwd });
  if (res.stdout.length === 0) return [];
  return res.stdout
    .split("\0")
    .filter((entry) => entry.length > 0)
    .sort((a, b) => a.localeCompare(b));
}

export async function inspectRepo(cwd: string, explicitBaseSha?: CommitSha): Promise<GitRepoInspection> {
  const gitDirRes = await execGit(["rev-parse", "--absolute-git-dir"], { cwd });
  const topRes = await execGit(["rev-parse", "--show-toplevel"], { cwd });
  const headRes = await execGit(["rev-parse", "HEAD"], { cwd });
  const headSha = parseCommitSha(headRes.stdout.trim(), "head_sha");

  const symBranch = await execGit(["symbolic-ref", "--short", "HEAD"], { cwd, allowNonZero: true });
  const branch =
    symBranch.exitCode === 0 && symBranch.stdout.trim().length > 0
      ? symBranch.stdout.trim()
      : (await execGit(["rev-parse", "--abbrev-ref", "HEAD"], { cwd })).stdout.trim();

  const remoteRes = await execGit(["remote", "get-url", "origin"], { cwd, allowNonZero: true });
  const remoteUrl = remoteRes.exitCode === 0 && remoteRes.stdout.trim().length > 0 ? stripUrlCredentials(remoteRes.stdout.trim()) : null;

  const baseSha = await resolveBaseSha(topRes.stdout.trim(), headSha, explicitBaseSha);
  const statusRes = await execGit(["status", "--porcelain=v1", "-uall"], { cwd: topRes.stdout.trim() });

  return {
    gitDir: gitDirRes.stdout.trim(),
    worktreeRoot: topRes.stdout.trim(),
    branch,
    headSha,
    baseSha,
    remoteUrl,
    porcelainStatus: statusRes.stdout,
  };
}

/** Only for a holder of the capture lock; everyone else calls `fingerprintWorkspace`. */
export async function computeWorkspaceFingerprint(cwd: string): Promise<string> {
  const head = (await execGit(["rev-parse", "HEAD"], { cwd })).stdout.trim();
  const status = (await execGit(["status", "--porcelain=v1", "-uall"], { cwd })).stdout;
  const staged = (await execGit(["diff", "--cached", "--binary", "HEAD"], { cwd })).stdoutBytes;
  const unstaged = (await execGit(["diff", "--binary"], { cwd })).stdoutBytes;
  const untracked = await listUntrackedPaths(cwd);

  const hash = createHash("sha256");
  hash.update(`head:${head}\n`);
  hash.update(`status:${status}\n`);
  hash.update("staged:");
  hash.update(staged);
  hash.update("unstaged:");
  hash.update(unstaged);

  for (const relPath of untracked) {
    const absPath = join(cwd, relPath);
    const stat = lstatSync(absPath);
    hash.update(`u:${relPath}:${stat.mode & 0o777}:`);
    if (stat.isFile()) {
      hash.update(readFileSync(absPath));
    } else {
      hash.update(`nonfile:${stat.isSymbolicLink() ? "symlink" : "other"}`);
    }
  }
  return hash.digest("hex");
}
