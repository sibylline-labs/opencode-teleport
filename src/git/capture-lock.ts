import { closeSync, constants, mkdirSync, openSync, rmSync, statSync, utimesSync, writeSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { TeleportError } from "../core/index";
import { execGit } from "./exec";

const LOCK_FILENAME = "teleport-attrs.lock";
const RETRY_MS = 25;
/** A holder touches its lock this often, so one untouched for the stale age was left by a crash. */
const TOUCH_MS = 10_000;
const STALE_AGE_MS = 60_000;

/** The repository's `info/attributes`: one file, shared by every worktree of the repository. */
export async function attributesPath(cwd: string): Promise<string> {
  const path = (await execGit(["rev-parse", "--git-path", "info/attributes"], { cwd })).stdout.trim();
  return isAbsolute(path) ? path : join(cwd, path);
}

/**
 * Runs `work` with no other capture of the same repository under way, in any worktree or process.
 *
 * A capture of non-UTF-8 edits turns text diffs off through `info/attributes` for a moment. Another
 * worktree's capture reading its diff in that moment would see a binary patch, and the secret scan would
 * find nothing in it.
 *
 * There is no deadline: a live capture ends, and a dead one's lock goes stale.
 */
export async function withCaptureLock<T>(cwd: string, work: () => Promise<T>): Promise<T> {
  const dir = dirname(await attributesPath(cwd));
  const lockPath = join(dir, LOCK_FILENAME);
  mkdirSync(dir, { recursive: true });
  while (!tryLock(lockPath)) await Bun.sleep(RETRY_MS);
  const touch = setInterval(() => {
    const now = new Date();
    try {
      utimesSync(lockPath, now, now);
    } catch {
      // Gone already; the capture it covered is unaffected.
    }
  }, TOUCH_MS);
  try {
    return await work();
  } finally {
    clearInterval(touch);
    rmSync(lockPath, { force: true });
  }
}

function tryLock(lockPath: string): boolean {
  try {
    const fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    try {
      writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), undefined, "utf8");
    } finally {
      closeSync(fd);
    }
    return true;
  } catch (err) {
    if ((err as { code?: string }).code !== "EEXIST") {
      throw new TeleportError("git_error", `Unable to acquire the capture lock at ${lockPath}.`, { path: lockPath });
    }
  }
  try {
    if (Date.now() - statSync(lockPath).mtimeMs > STALE_AGE_MS) rmSync(lockPath, { force: true });
  } catch {
    // The holder released it between the two calls; the next try takes it.
  }
  return false;
}
