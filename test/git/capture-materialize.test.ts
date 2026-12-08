import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  generateLeaseId,
  isTeleportError,
  parseSessionId,
  TELEPORT_BUNDLE_VERSION,
  type TeleportBundleV1,
} from "../../src/core/index";
import { captureWorkspace, execGit, inspectRepo, materializeWorkspace } from "../../src/git/index";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

async function createLinkedRepos(): Promise<{ readonly local: string; readonly remote: string; readonly origin: string }> {
  const root = makeTempDir("tpt-git-");
  const origin = join(root, "origin.git");
  const local = join(root, "local");
  const remote = join(root, "remote");
  mkdirSync(origin, { recursive: true });
  await execGit(["init", "--bare", "-b", "main"], { cwd: origin });
  await execGit(["clone", origin, local], { cwd: root });
  await execGit(["config", "user.email", "dev@example.com"], { cwd: local });
  await execGit(["config", "user.name", "Dev"], { cwd: local });
  writeFileSync(join(local, "app.ts"), "export const v = 1;\n");
  writeFileSync(join(local, "keep.txt"), "original\n");
  writeFileSync(join(local, "remove-me.txt"), "bye\n");
  writeFileSync(join(local, ".gitignore"), "ignored.log\n");
  await execGit(["add", "."], { cwd: local });
  await execGit(["commit", "-m", "initial"], { cwd: local });
  await execGit(["push", "-u", "origin", "main"], { cwd: local });

  await execGit(["clone", origin, remote], { cwd: root });
  await execGit(["config", "user.email", "dev@example.com"], { cwd: remote });
  await execGit(["config", "user.name", "Dev"], { cwd: remote });
  return { local, remote, origin };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("git workspace capture and transactional materialization", () => {
  // admits: boundary-io: proves byte-exact git status, commits, staged/unstaged/MM/deleted/untracked fidelity across real git repos
  test("captures and materializes unpushed commits, staged+unstaged edits, deletions, and untracked files losslessly", async () => {
    const { local, remote } = await createLinkedRepos();

    // Create feature branch + unpushed commit on local
    await execGit(["checkout", "-b", "feat/teleport-demo"], { cwd: local });
    writeFileSync(join(local, "committed.ts"), "export const committed = true;\n");
    await execGit(["add", "committed.ts"], { cwd: local });
    await execGit(["commit", "-m", "unpushed local commit"], { cwd: local });

    // Staged edit + unstaged edit on the same file (MM), staged deletion (D ), and untracked executable script
    writeFileSync(join(local, "app.ts"), "export const v = 2;\n");
    await execGit(["add", "app.ts"], { cwd: local });
    writeFileSync(join(local, "app.ts"), "export const v = 3;\n");
    await execGit(["rm", "remove-me.txt"], { cwd: local });
    writeFileSync(join(local, "keep.txt"), "unstaged edit\n");
    writeFileSync(join(local, "notes.md"), "untracked note\n");
    writeFileSync(join(local, "run.sh"), "#!/bin/sh\necho hi\n");
    chmodSync(join(local, "run.sh"), 0o755);
    writeFileSync(join(local, "ignored.log"), "must not be bundled\n");

    const localStatusBefore = (await execGit(["status", "--porcelain=v1", "-uall"], { cwd: local })).stdout;
    const captured = await captureWorkspace({ cwd: local });
    expect(captured.git_bundle).not.toBeNull();
    expect(captured.untracked_archive).not.toBeNull();

    const bundle: TeleportBundleV1 = {
      version: TELEPORT_BUNDLE_VERSION,
      repo: captured.repo,
      git_bundle: captured.git_bundle,
      worktree_patch: captured.worktree_patch,
      staged_patch: captured.staged_patch,
      unstaged_patch: captured.unstaged_patch,
      untracked_archive: captured.untracked_archive,
      session: { info: { id: parseSessionId("ses_0123456789abcdef") }, messages: [] },
      lease: { lease_id: generateLeaseId(), from_host: "local", issued_at: new Date().toISOString() },
    };

    // Place a gitignored file on remote to prove materialize preserves .gitignored files
    writeFileSync(join(remote, "ignored.log"), "remote ignored stays\n");

    await materializeWorkspace({ cwd: remote, bundle });

    const remoteStatus = (await execGit(["status", "--porcelain=v1", "-uall"], { cwd: remote })).stdout;
    const remoteInfo = await inspectRepo(remote);
    expect(remoteInfo.branch).toBe("feat/teleport-demo");
    expect(remoteInfo.headSha).toBe(captured.repo.head_sha);
    expect(remoteStatus).toBe(localStatusBefore);
    expect(readFileSync(join(remote, "app.ts"), "utf8")).toBe("export const v = 3;\n");
    expect(readFileSync(join(remote, "notes.md"), "utf8")).toBe("untracked note\n");
    expect(readFileSync(join(remote, "ignored.log"), "utf8")).toBe("remote ignored stays\n");
  });

  // admits: boundary-io: proves zero-unpushed-commit capture sets git_bundle=null and failed patch apply rolls back target worktree cleanly
  test("handles zero unpushed commits and rolls back target cleanly on corrupt patch apply", async () => {
    const { local, remote } = await createLinkedRepos();
    writeFileSync(join(local, "keep.txt"), "dirty only\n");

    const captured = await captureWorkspace({ cwd: local });
    expect(captured.git_bundle).toBeNull();

    // Put a local marker edit in remote before triggering a broken patch apply
    writeFileSync(join(remote, "keep.txt"), "remote precious state\n");
    writeFileSync(join(remote, "remote-untracked.txt"), "must survive rollback\n");

    const brokenBundle: TeleportBundleV1 = {
      version: TELEPORT_BUNDLE_VERSION,
      repo: captured.repo,
      git_bundle: null,
      worktree_patch: "diff --git a/nonexistent.ts b/nonexistent.ts\n--- a/nonexistent.ts\n+++ b/nonexistent.ts\n@@ -1 +1 @@\n-foo\n+bar\n",
      untracked_archive: null,
      session: { info: { id: parseSessionId("ses_0123456789abcdef") }, messages: [] },
      lease: { lease_id: generateLeaseId(), from_host: "local", issued_at: new Date().toISOString() },
    };

    let caught: unknown;
    try {
      await materializeWorkspace({ cwd: remote, bundle: brokenBundle });
    } catch (err) {
      caught = err;
    }
    expect(isTeleportError(caught) && caught.code === "patch_apply_failed").toBe(true);
    expect(readFileSync(join(remote, "keep.txt"), "utf8")).toBe("remote precious state\n");
    expect(readFileSync(join(remote, "remote-untracked.txt"), "utf8")).toBe("must survive rollback\n");
  });

  // admits: boundary-io: proves non-UTF-8 (Latin-1) tracked edits round-trip byte-for-byte even when .gitattributes sets diff, restores/removes info/attributes cleanly in normal repos and worktrees, and still rejects secrets on adjacent lines
  test("preserves non-UTF-8 tracked edits losslessly, restores info/attributes, and still scans secrets", async () => {
    const { local, remote } = await createLinkedRepos();

    // Commit a .gitattributes forcing text diff on *.txt so core.attributesFile would fail
    writeFileSync(join(local, ".gitattributes"), "*.txt diff\n");
    await execGit(["add", ".gitattributes"], { cwd: local });
    await execGit(["commit", "-m", "add gitattributes"], { cwd: local });
    await execGit(["push", "origin", "main"], { cwd: local });
    await execGit(["pull", "--ff-only", "origin", "main"], { cwd: remote });

    const latin1 = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]); // caf\xe9\n
    writeFileSync(join(local, "keep.txt"), latin1);

    const attrsPath = join(local, ".git", "info", "attributes");
    expect(existsSync(attrsPath)).toBe(false);

    const captured = await captureWorkspace({ cwd: local });
    expect(captured.worktree_patch).toContain("GIT binary patch");
    expect(captured.worktree_patch).not.toContain("\uFFFD");
    // Must not leave info/attributes behind when it did not exist
    expect(existsSync(attrsPath)).toBe(false);

    const bundle: TeleportBundleV1 = {
      version: TELEPORT_BUNDLE_VERSION,
      repo: captured.repo,
      git_bundle: captured.git_bundle,
      worktree_patch: captured.worktree_patch,
      staged_patch: captured.staged_patch,
      unstaged_patch: captured.unstaged_patch,
      untracked_archive: captured.untracked_archive,
      session: { info: { id: parseSessionId("ses_0123456789abcdef") }, messages: [] },
      lease: { lease_id: generateLeaseId(), from_host: "local", issued_at: new Date().toISOString() },
    };
    await materializeWorkspace({ cwd: remote, bundle });
    expect(readFileSync(join(remote, "keep.txt")).equals(latin1)).toBe(true);

    // Pre-existing info/attributes in a git worktree must be restored byte-for-byte
    const wtDir = join(makeTempDir("tpt-wt-"), "wt");
    await execGit(["worktree", "add", "-b", "wt-latin1", wtDir], { cwd: local });
    const existingAttrs = "# preserve me";
    writeFileSync(attrsPath, existingAttrs);
    writeFileSync(join(wtDir, "keep.txt"), latin1);
    const wtCap = await captureWorkspace({ cwd: wtDir });
    expect(wtCap.worktree_patch).toContain("GIT binary patch");
    expect(readFileSync(attrsPath, "utf8")).toBe(existingAttrs);

    // Secret on an adjacent line in a non-UTF-8 file must STILL be caught BEFORE binary conversion
    const syntheticPat = ["ghp", "_", "1234567890abcdef1234567890abcdef1234"].join("");
    const secretPlusLatin1 = Buffer.concat([
      latin1,
      Buffer.from(`const key = '${syntheticPat}';\n`, "utf8"),
    ]);
    writeFileSync(join(local, "keep.txt"), secretPlusLatin1);
    let secretErr: unknown;
    try {
      await captureWorkspace({ cwd: local });
    } catch (err) {
      secretErr = err;
    }
    expect(isTeleportError(secretErr) && secretErr.code === "secret_detected").toBe(true);
    expect(readFileSync(attrsPath, "utf8")).toBe(existingAttrs);
  });

  // admits: boundary-io: proves rollback snapshot preserves non-UTF-8 local edits byte-for-byte when incoming patch apply fails
  test("rollback preserves non-UTF-8 local edits byte-for-byte on patch apply failure", async () => {
    const { local, remote } = await createLinkedRepos();
    const latin1 = Buffer.from([0x72, 0xe9, 0x73, 0x75, 0x6d, 0xe9, 0x0a]); // r\xe9sum\xe9\n
    writeFileSync(join(remote, "keep.txt"), latin1);

    const info = await inspectRepo(local);
    const brokenBundle: TeleportBundleV1 = {
      version: TELEPORT_BUNDLE_VERSION,
      repo: { remote_url: info.remoteUrl, branch: info.branch, base_sha: info.baseSha, head_sha: info.headSha },
      git_bundle: null,
      worktree_patch: "diff --git a/missing.txt b/missing.txt\n--- a/missing.txt\n+++ b/missing.txt\n@@ -1 +1 @@\n-a\n+b\n",
      untracked_archive: null,
      session: { info: { id: parseSessionId("ses_0123456789abcdef") }, messages: [] },
      lease: { lease_id: generateLeaseId(), from_host: "local", issued_at: new Date().toISOString() },
    };

    let caught: unknown;
    try {
      await materializeWorkspace({ cwd: remote, bundle: brokenBundle });
    } catch (err) {
      caught = err;
    }
    expect(isTeleportError(caught) && caught.code === "patch_apply_failed").toBe(true);
    expect(readFileSync(join(remote, "keep.txt")).equals(latin1)).toBe(true);
  });
});
