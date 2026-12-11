import { describe, expect, test } from "bun:test";
import {
  abortLocalHandoff,
  acceptRemoteLease,
  assertLocalCanPull,
  assertLocalCanWrite,
  beginLocalHandoff,
  commitLocalHandoff,
  generateLeaseId,
  generateOpToken,
  isTeleportError,
  parseCommitSha,
  parseSessionId,
  reclaimLocalLease,
  releaseRemoteLease,
} from "../../src/core/index";

const SID = parseSessionId("ses_0123456789abcdef");
const SHA = parseCommitSha("a".repeat(40));
const REMOTE = { url: "http://127.0.0.1:4096", directory: "/tmp/remote", transport: "local" as const };

describe("core single-writer lease state machine", () => {
  // admits: algorithmic: enforces local_active -> handing_off -> handed_off -> local_active lifecycle and blocks concurrent/split-brain ops
  test("guards concurrent handoffs, vacated writes, and workspace divergence", () => {
    const op1 = generateOpToken();
    const t0 = "2026-12-07T20:00:00.000Z";
    const inFlight = beginLocalHandoff(undefined, { sessionId: SID, opToken: op1, nowIso: t0 });
    expect(inFlight.state).toBe("handing_off");

    // Second concurrent push while in flight must fail closed (SM2)
    let inFlightErr: unknown;
    try {
      beginLocalHandoff(inFlight, { sessionId: SID, opToken: generateOpToken(), nowIso: "2026-12-07T20:00:05.000Z" });
    } catch (err) {
      inFlightErr = err;
    }
    expect(isTeleportError(inFlightErr) && inFlightErr.code === "lease_in_flight").toBe(true);

    // Commit handoff with matching op_token -> handed_off
    const leaseId = generateLeaseId();
    const handedOff = commitLocalHandoff(inFlight, {
      sessionId: SID,
      opToken: op1,
      leaseId,
      fromHost: "dev-laptop",
      remote: REMOTE,
      handoffHeadSha: SHA,
      handoffFingerprint: "fp-1",
      nowIso: "2026-12-07T20:00:10.000Z",
    });
    expect(handedOff.state).toBe("handed_off");

    // Vacated copy refuses writes and unforced re-push
    expect(() => assertLocalCanWrite(handedOff, SID)).toThrow();
    let conflictErr: unknown;
    try {
      beginLocalHandoff(handedOff, { sessionId: SID, opToken: generateOpToken(), nowIso: "2026-12-07T20:01:00.000Z" });
    } catch (err) {
      conflictErr = err;
    }
    expect(isTeleportError(conflictErr) && conflictErr.code === "lease_conflict").toBe(true);

    // Diverged local fingerprint blocks unforced pull
    let divergeErr: unknown;
    try {
      assertLocalCanPull(handedOff, { sessionId: SID, currentFingerprint: "fp-mutated" });
    } catch (err) {
      divergeErr = err;
    }
    expect(isTeleportError(divergeErr) && divergeErr.code === "workspace_diverged").toBe(true);

    // Matching fingerprint permits pull and reclaim -> local_active
    assertLocalCanPull(handedOff, { sessionId: SID, currentFingerprint: "fp-1" });
    const reclaimed = reclaimLocalLease(handedOff, {
      sessionId: SID,
      leaseId: generateLeaseId(),
      nowIso: "2026-12-07T20:02:00.000Z",
    });
    expect(reclaimed.state).toBe("local_active");
    expect(reclaimed.lease_id).toBeNull();
    expect(reclaimed.remote).toBeNull();
    expect(() => assertLocalCanWrite(reclaimed, SID)).not.toThrow();
  });

  // admits: algorithmic: prevents a failed push after pull/reclaim (or legacy stale remote fields) from corrupting local_active into handed_off while preserving handed_off on aborted --force re-push
  test("abortLocalHandoff restores exact prior state after reclaim, on legacy stale records, and on forced re-push", () => {
    const op1 = generateOpToken();
    const lease1 = generateLeaseId();
    const handedOff = commitLocalHandoff(
      beginLocalHandoff(undefined, { sessionId: SID, opToken: op1, nowIso: "2026-12-07T20:00:00.000Z" }),
      {
        sessionId: SID,
        opToken: op1,
        leaseId: lease1,
        fromHost: "dev-laptop",
        remote: REMOTE,
        handoffHeadSha: SHA,
        handoffFingerprint: "fp-1",
        nowIso: "2026-12-07T20:00:10.000Z",
      },
    );

    // 1. Pull/reclaim -> failed dirty push -> abort MUST stay local_active so clean retry succeeds
    const reclaimed = reclaimLocalLease(handedOff, {
      sessionId: SID,
      leaseId: generateLeaseId(),
      nowIso: "2026-12-07T20:01:00.000Z",
    });
    const op2 = generateOpToken();
    const failedPush = beginLocalHandoff(reclaimed, {
      sessionId: SID,
      opToken: op2,
      nowIso: "2026-12-07T20:02:00.000Z",
    });
    expect(failedPush.prior_state).toBe("local_active");
    const abortedAfterReclaim = abortLocalHandoff(failedPush, {
      sessionId: SID,
      opToken: op2,
      nowIso: "2026-12-07T20:02:01.000Z",
    });
    expect(abortedAfterReclaim?.state).toBe("local_active");
    expect(abortedAfterReclaim?.prior_state).toBeUndefined();
    expect(() => assertLocalCanWrite(abortedAfterReclaim, SID)).not.toThrow();

    // Clean retry immediately succeeds without --force
    const retryOp = generateOpToken();
    const retried = beginLocalHandoff(abortedAfterReclaim, {
      sessionId: SID,
      opToken: retryOp,
      nowIso: "2026-12-07T20:02:02.000Z",
    });
    expect(retried.state).toBe("handing_off");

    // 2. Legacy on-disk local_active record carrying stale lease_id + remote MUST still abort to local_active
    const legacyReclaimed = {
      ...reclaimed,
      lease_id: lease1,
      remote: REMOTE,
    };
    const opLegacy = generateOpToken();
    const inFlightLegacy = beginLocalHandoff(legacyReclaimed, {
      sessionId: SID,
      opToken: opLegacy,
      nowIso: "2026-12-07T20:03:00.000Z",
    });
    const abortedLegacy = abortLocalHandoff(inFlightLegacy, {
      sessionId: SID,
      opToken: opLegacy,
      nowIso: "2026-12-07T20:03:01.000Z",
    });
    expect(abortedLegacy?.state).toBe("local_active");
    expect(() => assertLocalCanWrite(abortedLegacy, SID)).not.toThrow();

    // 3. Aborted --force re-push on an actually handed_off session restores handed_off
    const opForce = generateOpToken();
    const inFlightForce = beginLocalHandoff(handedOff, {
      sessionId: SID,
      opToken: opForce,
      force: true,
      nowIso: "2026-12-07T20:04:00.000Z",
    });
    expect(inFlightForce.prior_state).toBe("handed_off");
    const abortedForce = abortLocalHandoff(inFlightForce, {
      sessionId: SID,
      opToken: opForce,
      nowIso: "2026-12-07T20:04:01.000Z",
    });
    expect(abortedForce?.state).toBe("handed_off");
    expect(abortedForce?.remote).toEqual(REMOTE);
    expect(() => assertLocalCanWrite(abortedForce, SID)).toThrow();
  });

  // admits: algorithmic: verifies abortLocalHandoff rolls back failed handoff without burning lease (SM1/SM3) and remote accept/release transitions
  test("rolls back failed handoff cleanly and guards remote active lease conflicts", () => {
    const op1 = generateOpToken();
    const inFlight = beginLocalHandoff(undefined, {
      sessionId: SID,
      opToken: op1,
      nowIso: "2026-12-07T20:00:00.000Z",
    });

    // Wrong opToken does not touch state (k-step CAS disjointness)
    const untouched = abortLocalHandoff(inFlight, {
      sessionId: SID,
      opToken: "op_wrong",
      nowIso: "2026-12-07T20:00:01.000Z",
    });
    expect(untouched?.state).toBe("handing_off");

    // Matching opToken reverts to local_active
    const reverted = abortLocalHandoff(inFlight, {
      sessionId: SID,
      opToken: op1,
      nowIso: "2026-12-07T20:00:02.000Z",
    });
    expect(reverted?.state).toBe("local_active");

    // Remote lease accepts first lease, blocks conflicting second lease without force, and releases cleanly
    const l1 = generateLeaseId();
    const l2 = generateLeaseId();
    const remoteActive = acceptRemoteLease(undefined, {
      sessionId: SID,
      leaseId: l1,
      fromHost: "laptop-a",
      nowIso: "2026-12-07T20:00:05.000Z",
    });
    expect(() =>
      acceptRemoteLease(remoteActive, {
        sessionId: SID,
        leaseId: l2,
        fromHost: "laptop-b",
        nowIso: "2026-12-07T20:00:06.000Z",
      }),
    ).toThrow();

    const released = releaseRemoteLease(remoteActive, {
      sessionId: SID,
      leaseId: l1,
      nowIso: "2026-12-07T20:01:00.000Z",
    });
    expect(released.state).toBe("released");
    expect(() => assertLocalCanWrite(released, SID)).toThrow();
  });
});
