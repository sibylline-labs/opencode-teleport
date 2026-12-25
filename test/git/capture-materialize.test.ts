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
import { captureWorkspace, execGit, fingerprintWorkspace, inspectRepo, materializeWorkspace } from "../../src/git/index";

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
  // admits: boundary-io: worktrees share one info/attributes, so a capture that turned text diffs off must keep the others out, or their secret scan reads a binary patch and passes; only a held lock on disk shows it
  test("waits for a capture in another worktree before scanning, so a secret cannot hide in a binary diff", async () => {
    const { local } = await createLinkedRepos();
    const sibling = join(local, "..", "sibling");
    await execGit(["worktree", "add", "-b", "feat/sibling", sibling], { cwd: local });
    writeFileSync(join(sibling, "app.ts"), `export const key = "ghp_${"a1B2c3D4e5F6g7H8".repeat(2)}xyZ9";\n`);
    const info = join(local, ".git", "info");
    const lock = join(info, "teleport-attrs.lock");
    writeFileSync(lock, "{}");
    writeFileSync(join(info, "attributes"), "* -diff\n");

    let settled = false;
    const capture = captureWorkspace({ cwd: sibling }).finally(() => (settled = true));
    capture.catch(() => undefined);
    await Bun.sleep(300);
    expect(settled).toBe(false);
    rmSync(join(info, "attributes"));
    rmSync(lock);
    await expect(capture).rejects.toMatchObject({ code: "secret_detected" });
    expect(existsSync(lock)).toBe(false);
  });

  // admits: boundary-io: the same shared file changes what a fingerprint reads, so a pull beside another worktree's capture would report edits nobody made
  test("waits for a capture in another worktree before taking a fingerprint", async () => {
    const { local } = await createLinkedRepos();
    writeFileSync(join(local, "app.ts"), "edited\n");
    const before = await fingerprintWorkspace(local);
    const info = join(local, ".git", "info");
    writeFileSync(join(info, "teleport-attrs.lock"), "{}");
    writeFileSync(join(info, "attributes"), "* -diff\n");

    const during = fingerprintWorkspace(local);
    await Bun.sleep(300);
    rmSync(join(info, "attributes"));
    rmSync(join(info, "teleport-attrs.lock"));
    expect(await during).toBe(before);
  });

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

  // admits: boundary-io: proves materialize succeeds when pre-handoff staged, unstaged, binary, and untracked files were committed remotely without git checkout overwrite abort
  test("materializes remote commits that touch pre-handoff dirty tracked, binary, and untracked files", async () => {
    const { local, remote } = await createLinkedRepos();
    const initialPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
    const editedPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x02, 0x03]);
    writeFileSync(join(local, "README.md"), "# Initial\n");
    writeFileSync(join(local, "logo.png"), initialPng);
    await execGit(["add", "README.md", "logo.png"], { cwd: local });
    await execGit(["commit", "-m", "add readme and logo"], { cwd: local });
    await execGit(["push", "origin", "main"], { cwd: local });
    await execGit(["pull", "--ff-only", "origin", "main"], { cwd: remote });

    // Pre-handoff local dirty state: staged app.ts, unstaged README.md, unstaged binary logo.png, untracked notes/todo.txt, and ignored file
    writeFileSync(join(local, "app.ts"), "export const v = 2;\n");
    await execGit(["add", "app.ts"], { cwd: local });
    writeFileSync(join(local, "README.md"), "# Local WIP\n");
    writeFileSync(join(local, "logo.png"), editedPng);
    mkdirSync(join(local, "notes"), { recursive: true });
    writeFileSync(join(local, "notes/todo.txt"), "finish feature\n");
    writeFileSync(join(local, "ignored.log"), "local ignored stays\n");

    const handoffCap = await captureWorkspace({ cwd: local });
    const handoffBundle: TeleportBundleV1 = {
      version: TELEPORT_BUNDLE_VERSION,
      repo: handoffCap.repo,
      git_bundle: handoffCap.git_bundle,
      worktree_patch: handoffCap.worktree_patch,
      staged_patch: handoffCap.staged_patch,
      unstaged_patch: handoffCap.unstaged_patch,
      untracked_archive: handoffCap.untracked_archive,
      session: { info: { id: parseSessionId("ses_0123456789abcdef") }, messages: [] },
      lease: { lease_id: generateLeaseId(), from_host: "local", issued_at: new Date().toISOString() },
    };
    await materializeWorkspace({ cwd: remote, bundle: handoffBundle });

    // Remote agent commits all pre-handoff dirty tracked, binary, and untracked files, adds another commit, and leaves a new dirty edit
    await execGit(["add", "app.ts", "README.md", "logo.png", "notes/todo.txt"], { cwd: remote });
    await execGit(["commit", "-m", "remote commits handoff work"], { cwd: remote });
    writeFileSync(join(remote, "remote-feature.ts"), "export const remote = true;\n");
    await execGit(["add", "remote-feature.ts"], { cwd: remote });
    await execGit(["commit", "-m", "remote follow-up commit"], { cwd: remote });
    writeFileSync(join(remote, "README.md"), "# Remote Dirty Followup\n");
    writeFileSync(join(remote, "remote-only.txt"), "new untracked from remote\n");

    const pullCap = await captureWorkspace({ cwd: remote, baseSha: handoffCap.repo.base_sha });
    const pullBundle: TeleportBundleV1 = {
      version: TELEPORT_BUNDLE_VERSION,
      repo: pullCap.repo,
      git_bundle: pullCap.git_bundle,
      worktree_patch: pullCap.worktree_patch,
      staged_patch: pullCap.staged_patch,
      unstaged_patch: pullCap.unstaged_patch,
      untracked_archive: pullCap.untracked_archive,
      session: { info: { id: parseSessionId("ses_0123456789abcdef") }, messages: [] },
      lease: { lease_id: generateLeaseId(), from_host: "remote", issued_at: new Date().toISOString() },
    };

    const remoteStatus = (await execGit(["status", "--porcelain=v1", "-uall"], { cwd: remote })).stdout;
    const mat = await materializeWorkspace({ cwd: local, bundle: pullBundle });

    expect(mat.headSha).toBe(pullCap.repo.head_sha);
    expect((await execGit(["status", "--porcelain=v1", "-uall"], { cwd: local })).stdout).toBe(remoteStatus);
    expect(readFileSync(join(local, "app.ts"), "utf8")).toBe("export const v = 2;\n");
    expect(readFileSync(join(local, "README.md"), "utf8")).toBe("# Remote Dirty Followup\n");
    expect(readFileSync(join(local, "logo.png")).equals(editedPng)).toBe(true);
    expect(readFileSync(join(local, "notes/todo.txt"), "utf8")).toBe("finish feature\n");
    expect(readFileSync(join(local, "remote-feature.ts"), "utf8")).toBe("export const remote = true;\n");
    expect(readFileSync(join(local, "remote-only.txt"), "utf8")).toBe("new untracked from remote\n");
    expect(readFileSync(join(local, "ignored.log"), "utf8")).toBe("local ignored stays\n");
  });

  // admits: boundary-io: proves mid-materialize patch failure restores exact pre-pull staged, unstaged, binary, and untracked state even when incoming HEAD committed those paths
  test("rolls back to exact pre-pull dirty staged, unstaged, binary, and untracked state if incoming patch fails", async () => {
    const { local, remote } = await createLinkedRepos();
    const initialPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
    const localEditedPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x09]);
    writeFileSync(join(local, "README.md"), "# Initial\n");
    writeFileSync(join(local, "logo.png"), initialPng);
    await execGit(["add", "README.md", "logo.png"], { cwd: local });
    await execGit(["commit", "-m", "add readme and logo"], { cwd: local });
    await execGit(["push", "origin", "main"], { cwd: local });
    await execGit(["pull", "--ff-only", "origin", "main"], { cwd: remote });

    // Local pre-pull dirty state (staged + unstaged + binary + untracked)
    writeFileSync(join(local, "app.ts"), "export const v = 42;\n");
    await execGit(["add", "app.ts"], { cwd: local });
    writeFileSync(join(local, "README.md"), "# Local Pre-Pull Unstaged\n");
    writeFileSync(join(local, "logo.png"), localEditedPng);
    mkdirSync(join(local, "notes"), { recursive: true });
    writeFileSync(join(local, "notes/todo.txt"), "local untracked note\n");
    const prePullStatus = (await execGit(["status", "--porcelain=v1", "-uall"], { cwd: local })).stdout;
    const prePullHead = (await inspectRepo(local)).headSha;

    // Remote creates a commit touching those same paths
    writeFileSync(join(remote, "app.ts"), "export const v = 99;\n");
    writeFileSync(join(remote, "README.md"), "# Remote Committed\n");
    mkdirSync(join(remote, "notes"), { recursive: true });
    writeFileSync(join(remote, "notes/todo.txt"), "remote committed note\n");
    await execGit(["add", "app.ts", "README.md", "notes/todo.txt"], { cwd: remote });
    await execGit(["commit", "-m", "remote commit touching same paths"], { cwd: remote });
    const remoteCap = await captureWorkspace({ cwd: remote });

    const brokenBundle: TeleportBundleV1 = {
      version: TELEPORT_BUNDLE_VERSION,
      repo: remoteCap.repo,
      git_bundle: remoteCap.git_bundle,
      worktree_patch: "diff --git a/missing.ts b/missing.ts\n--- a/missing.ts\n+++ b/missing.ts\n@@ -1 +1 @@\n-a\n+b\n",
      staged_patch: "",
      unstaged_patch: "diff --git a/missing.ts b/missing.ts\n--- a/missing.ts\n+++ b/missing.ts\n@@ -1 +1 @@\n-a\n+b\n",
      untracked_archive: null,
      session: { info: { id: parseSessionId("ses_0123456789abcdef") }, messages: [] },
      lease: { lease_id: generateLeaseId(), from_host: "remote", issued_at: new Date().toISOString() },
    };

    let caught: unknown;
    try {
      await materializeWorkspace({ cwd: local, bundle: brokenBundle });
    } catch (err) {
      caught = err;
    }
    expect(isTeleportError(caught) && caught.code === "patch_apply_failed").toBe(true);
    expect((await inspectRepo(local)).headSha).toBe(prePullHead);
    expect((await execGit(["status", "--porcelain=v1", "-uall"], { cwd: local })).stdout).toBe(prePullStatus);
    expect(readFileSync(join(local, "app.ts"), "utf8")).toBe("export const v = 42;\n");
    expect(readFileSync(join(local, "README.md"), "utf8")).toBe("# Local Pre-Pull Unstaged\n");
    expect(readFileSync(join(local, "logo.png")).equals(localEditedPng)).toBe(true);
    expect(readFileSync(join(local, "notes/todo.txt"), "utf8")).toBe("local untracked note\n");
  });
});
