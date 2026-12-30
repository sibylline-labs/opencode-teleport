import { execGit } from "./exec";

/** The worktree of this repository that has `branch` checked out, or null. */
export async function worktreeWithBranch(cwd: string, branch: string): Promise<string | null> {
  const { stdout } = await execGit(["worktree", "list", "--porcelain", "-z"], { cwd });
  for (const block of stdout.split("\0\0")) {
    const fields = block.split("\0");
    const path = fields.find((f) => f.startsWith("worktree "))?.slice("worktree ".length);
    if (path !== undefined && fields.includes(`branch refs/heads/${branch}`)) return path;
  }
  return null;
}

/** Adds a worktree on no branch; the bundle restored into it brings its own. */
export async function addDetachedWorktree(cwd: string, path: string): Promise<void> {
  await execGit(["worktree", "add", "--detach", path, "HEAD"], { cwd });
}

/** Removes a worktree with nothing uncommitted in it; git keeps any other. */
export async function removeUnusedWorktree(cwd: string, path: string): Promise<void> {
  await execGit(["worktree", "remove", path], { cwd, allowNonZero: true });
}
