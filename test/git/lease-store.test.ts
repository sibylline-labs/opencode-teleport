import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  beginLocalHandoff,
  commitLocalHandoff,
  generateLeaseId,
  generateOpToken,
  isTeleportError,
  parseCommitSha,
  parseSessionId,
} from "../../src/core/index";
import { mutateSessionLease, readSessionLease } from "../../src/git/index";

const tempDirs: string[] = [];
const SID = parseSessionId("ses_lease0123456789");
const SHA = parseCommitSha("b".repeat(40));

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("git atomic lease store (.git/teleport-leases.json)", () => {
  // admits: boundary-io: exercises real O_EXCL lockfile contention and proves only one of two concurrent push mutations acquires handing_off
  test("serializes concurrent mutations with O_EXCL lockfile so only one push wins handing_off", async () => {
    const gitDir = mkdtempSync("/private/var/folders/sh/lq9shzjd2t95dwn_fw5rylqr0000gn/T/opencode/tpt-lease-");
    tempDirs.push(gitDir);

    const attempt = (opToken: string) =>
      mutateSessionLease(gitDir, SID, (current) => {
        const next = beginLocalHandoff(current, {
          sessionId: SID,
          opToken,
          nowIso: new Date().toISOString(),
        });
        return { next, result: next };
      });

    const [r1, r2] = await Promise.allSettled([attempt(generateOpToken()), attempt(generateOpToken())]);
    const fulfilled = [r1, r2].filter((r) => r.status === "fulfilled");
    const rejected = [r1, r2].filter((r) => r.status === "rejected");

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const reason = rejected[0]?.status === "rejected" ? rejected[0].reason : undefined;
    expect(isTeleportError(reason) && reason.code === "lease_in_flight").toBe(true);
  });

  // admits: boundary-io: verifies stale lockfile cleanup and atomic persistence across read-back
  test("recovers stale lockfile and persists committed handed_off state atomically", async () => {
    const gitDir = mkdtempSync("/private/var/folders/sh/lq9shzjd2t95dwn_fw5rylqr0000gn/T/opencode/tpt-lease-stale-");
    tempDirs.push(gitDir);

    const staleLock = join(gitDir, "teleport-leases.lock");
    writeFileSync(staleLock, "{}");
    const past = new Date(Date.now() - 120_000);
    utimesSync(staleLock, past, past);

    const opToken = generateOpToken();
    const leaseId = generateLeaseId();
    await mutateSessionLease(
      gitDir,
      SID,
      (cur) => ({
        next: beginLocalHandoff(cur, { sessionId: SID, opToken, nowIso: new Date().toISOString() }),
        result: undefined,
      }),
      { staleLockAgeMs: 1000 },
    );

    await mutateSessionLease(gitDir, SID, (cur) => ({
      next: commitLocalHandoff(cur, {
        sessionId: SID,
        opToken,
        leaseId,
        fromHost: "mac",
        remote: { url: "http://127.0.0.1:4096", directory: "/repo", transport: "rpc" },
        handoffHeadSha: SHA,
        handoffFingerprint: "fp-xyz",
        nowIso: new Date().toISOString(),
      }),
      result: undefined,
    }));

    const persisted = readSessionLease(gitDir, SID);
    expect(persisted?.state).toBe("handed_off");
    expect(persisted?.lease_id).toBe(leaseId);
  });
});
