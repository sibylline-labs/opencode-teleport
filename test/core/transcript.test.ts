import { describe, expect, test } from "bun:test";
import {
  isInterruptedSessionExport,
  normalizeCloudBranch,
  parseCommitSha,
  parseSessionId,
  redactSessionCredentials,
  stitchSessionHistory,
  trimSessionToCompaction,
  type SessionExportPayload,
} from "../../src/core/index";

const SID = parseSessionId("ses_0123456789abcdef01234567");
const SHA = parseCommitSha("abcdef1234567890abcdef1234567890abcdef12");

function makeSession(messages: readonly Record<string, unknown>[]): SessionExportPayload {
  return {
    info: { id: SID, title: "Long multi-compaction session" },
    messages,
  };
}

describe("transcript compaction trimming, lossless pull stitching, and cloud redaction", () => {
  // admits: unit: pins compaction-tail trimming at metadata.keepID and compaction fallback so >16 MiB multi-compaction sessions stay under cloud body limits
  test("trimSessionToCompaction prefers keepID when it fits and falls back to compaction checkpoint", () => {
    const huge = "x".repeat(4000);
    const messages: Record<string, unknown>[] = [
      { id: "msg_001", type: "user", text: huge },
      { id: "msg_002", type: "assistant", text: huge },
      { id: "msg_003", type: "compaction", status: "completed", summary: "older compaction" },
      { id: "msg_004", type: "user", text: huge },
      { id: "msg_keep", type: "assistant", text: "recent context before latest compaction" },
      { id: "msg_006", type: "user", text: "question right before compaction" },
      {
        id: "msg_comp_latest",
        type: "compaction",
        status: "completed",
        metadata: { keepID: "msg_keep" },
        summary: "latest summary",
      },
      { id: "msg_008", type: "user", text: "live turn after compaction" },
    ];
    const session = makeSession(messages);

    // Budget comfortably fits keepID..end (~400 bytes), refuses full (~12 KB)
    const trimmedKeep = trimSessionToCompaction(session, 2000);
    expect(trimmedKeep.trimmedCount).toBe(4);
    expect(trimmedKeep.anchorMessageId).toBe("msg_keep");
    expect(trimmedKeep.session.messages.map((m) => m["id"])).toEqual([
      "msg_keep",
      "msg_006",
      "msg_comp_latest",
      "msg_008",
    ]);

    // When keepID window itself exceeds budget, fall back to the compaction message itself
    const bigRecent = messages.map((m) =>
      m["id"] === "msg_keep" ? { ...m, text: "y".repeat(3000) } : m,
    );
    const trimmedComp = trimSessionToCompaction(makeSession(bigRecent), 1000);
    expect(trimmedComp.trimmedCount).toBe(6);
    expect(trimmedComp.anchorMessageId).toBe("msg_comp_latest");
    expect(trimmedComp.session.messages.map((m) => m["id"])).toEqual(["msg_comp_latest", "msg_008"]);
  });

  // admits: unit: verifies incomplete compactions are ignored and small sessions are left untouched
  test("trimSessionToCompaction ignores pending/failed compactions and small sessions", () => {
    const small = makeSession([
      { id: "msg_1", type: "user", text: "hi" },
      { id: "msg_2", type: "compaction", status: "completed", summary: "s" },
      { id: "msg_3", type: "user", text: "after" },
    ]);
    const untouched = trimSessionToCompaction(small, 100_000);
    expect(untouched.trimmedCount).toBe(0);
    expect(untouched.session.messages).toHaveLength(3);

    const incomplete = makeSession([
      { id: "msg_1", type: "user", text: "a".repeat(2000) },
      { id: "msg_2", type: "compaction", status: "failed", summary: "" },
      { id: "msg_3", type: "user", text: "after" },
    ]);
    const noTrim = trimSessionToCompaction(incomplete, 500);
    expect(noTrim.trimmedCount).toBe(0);
  });

  // admits: unit: proves lossless pull-back stitching restores pre-compaction local scrollback without duplicate message IDs
  test("stitchSessionHistory prepends pre-compaction local prefix losslessly and handles fresh clones", () => {
    const localBackup = makeSession([
      { id: "msg_001", type: "user", text: "day 1" },
      { id: "msg_002", type: "assistant", text: "day 1 reply" },
      { id: "msg_keep", type: "assistant", text: "kept" },
      { id: "msg_comp", type: "compaction", status: "completed", summary: "summary" },
      { id: "msg_005", type: "user", text: "before cloud" },
    ]);
    const pulled = makeSession([
      { id: "msg_keep", type: "assistant", text: "kept" },
      { id: "msg_comp", type: "compaction", status: "completed", summary: "summary" },
      { id: "msg_005", type: "user", text: "before cloud" },
      { id: "msg_cloud_1", type: "user", text: "cloud prompt" },
      { id: "msg_cloud_2", type: "assistant", text: "cloud reply" },
    ]);

    const stitched = stitchSessionHistory(localBackup, pulled);
    expect(stitched.stitchedPrefixCount).toBe(2);
    expect(stitched.session.messages.map((m) => m["id"])).toEqual([
      "msg_001",
      "msg_002",
      "msg_keep",
      "msg_comp",
      "msg_005",
      "msg_cloud_1",
      "msg_cloud_2",
    ]);

    // Pulling onto a fresh clone (empty backup) or non-trimmed session is a no-op
    expect(stitchSessionHistory(makeSession([]), pulled).stitchedPrefixCount).toBe(0);
    expect(stitchSessionHistory(localBackup, localBackup).stitchedPrefixCount).toBe(0);
  });

  // admits: unit: ensures cloud-bound transcript redaction scrubs known credential shapes without mutating the local copy or IDs
  test("redactSessionCredentials scrubs cloud-bound credentials without mutating input or identifiers", () => {
    const fakeSib = ["sib", "_", "abcdefghijklmnopqrstuvwxyz1234"].join("");
    const fakeGhp = ["ghp", "_", "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcd"].join("");
    const fakePem = ["-----BEGIN ", "PRIVATE KEY-----\nMIIE...\n-----END ", "PRIVATE KEY-----"].join("");
    const benignWord = "task_abcdefghijklmnopqrstuvwxyz1234";

    const original = makeSession([
      {
        id: "msg_001",
        type: "assistant",
        content: [
          { type: "text", text: `saw ${fakeSib} and ${fakeGhp} and ${benignWord}` },
          { type: "tool", call_id: "call_123", output: fakePem },
        ],
      },
    ]);

    const res = redactSessionCredentials(original);
    expect(res.redactedCount).toBe(3);
    const outJson = JSON.stringify(res.session);
    expect(outJson).not.toContain(fakeSib);
    expect(outJson).not.toContain(fakeGhp);
    expect(outJson).not.toContain("BEGIN PRIVATE KEY");
    expect(outJson).toContain(benignWord);
    expect(outJson).toContain("[REDACTED]");
    // Local original object must remain untouched
    expect(JSON.stringify(original)).toContain(fakeSib);
  });

  // admits: unit: pins detached HEAD cloud branch normalization so remote git checkout -B never fails on literal HEAD
  test("normalizeCloudBranch maps detached HEAD to synthetic branch and leaves named branches alone", () => {
    expect(normalizeCloudBranch("HEAD", SHA)).toBe("teleport/detached-abcdef12");
    expect(normalizeCloudBranch("main", SHA)).toBe("main");
    expect(normalizeCloudBranch("feat/work", SHA)).toBe("feat/work");
  });

  // admits: algorithmic: pins interrupted-turn detection across outcome="interrupted", trailing aborted assistant messages, and completed/idle sessions
  test("isInterruptedSessionExport detects interrupted outcome and trailing aborted turns without false positives", () => {
    expect(
      isInterruptedSessionExport({
        info: { id: SID, outcome: "interrupted" },
        messages: [{ id: "m1", type: "user", text: "work" }],
      }),
    ).toBe(true);

    expect(
      isInterruptedSessionExport({
        info: { id: SID },
        messages: [
          { id: "m1", type: "user", text: "work" },
          { id: "m2", type: "assistant", finish: "error", error: { type: "aborted", message: "Step interrupted" } },
          { id: "m3", type: "idle" },
          { id: "m4", type: "model-switched" },
        ],
      }),
    ).toBe(true);

    expect(
      isInterruptedSessionExport({
        info: { id: SID, outcome: "succeeded" },
        messages: [{ id: "m1", type: "assistant", finish: "stop" }],
      }),
    ).toBe(false);

    expect(
      isInterruptedSessionExport({
        info: { id: SID, outcome: "failed" },
        messages: [
          { id: "m1", type: "assistant", finish: "error", error: { type: "rate_limit" } },
          { id: "m2", type: "idle" },
        ],
      }),
    ).toBe(false);

    expect(isInterruptedSessionExport({ info: { id: SID }, messages: [] })).toBe(false);
  });
});
