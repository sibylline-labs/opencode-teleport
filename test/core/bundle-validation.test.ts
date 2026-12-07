import { describe, expect, test } from "bun:test";
import {
  generateLeaseId,
  isTeleportError,
  parseTeleportBundle,
  TELEPORT_BUNDLE_VERSION,
} from "../../src/core/index";

describe("core teleport-bundle@1 validation", () => {
  // admits: algorithmic: verifies cross-field consistency (head_sha !== base_sha requires git_bundle) and strict version/size enforcement
  test("validates well-formed bundle and rejects wrong version or missing git_bundle on unpushed commits", () => {
    const shaA = "1".repeat(40);
    const shaB = "2".repeat(40);
    const valid = parseTeleportBundle({
      version: TELEPORT_BUNDLE_VERSION,
      repo: { remote_url: "git@github.com:org/repo.git", branch: "feat/x", base_sha: shaA, head_sha: shaA },
      git_bundle: null,
      worktree_patch: "",
      untracked_archive: null,
      session: { info: { id: "ses_abcdefgh1234", title: "Demo" }, messages: [] },
      lease: { lease_id: generateLeaseId(), from_host: "macbook", issued_at: "2026-12-07T20:00:00.000Z" },
    });
    expect(valid.version).toBe("teleport-bundle@1");
    expect(String(valid.repo.base_sha)).toBe(shaA);

    // Wrong version refused
    let verErr: unknown;
    try {
      parseTeleportBundle({ ...valid, version: "teleport-bundle@2" });
    } catch (err) {
      verErr = err;
    }
    expect(isTeleportError(verErr) && verErr.code === "invalid_bundle").toBe(true);

    // Differing base_sha and head_sha with null git_bundle refused
    let missingBundleErr: unknown;
    try {
      parseTeleportBundle({
        ...valid,
        repo: { ...valid.repo, head_sha: shaB },
        git_bundle: null,
      });
    } catch (err) {
      missingBundleErr = err;
    }
    expect(isTeleportError(missingBundleErr) && missingBundleErr.code === "invalid_bundle").toBe(true);

    // Oversized patch refused
    let patchErr: unknown;
    try {
      parseTeleportBundle({ ...valid, worktree_patch: "x".repeat(2048) }, { maxPatchBytes: 1024 });
    } catch (err) {
      patchErr = err;
    }
    expect(isTeleportError(patchErr) && patchErr.code === "size_limit_exceeded").toBe(true);
  });
});
