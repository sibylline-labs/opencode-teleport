// admits: boundary-io: pins empty-catalog cold-location retry and terminal fallback in applyLocalModelResolution against transient empty /api/model responses from OpenCode V2
import { describe, expect, test } from "bun:test";
import { parseSessionId, type LocalModelEntry, type SessionModelRef } from "../../src/core/index";
import { applyLocalModelResolution } from "../../src/engine/pull-model";

const SID = parseSessionId("ses_pullmodelretry01");

describe("applyLocalModelResolution", () => {
  // admits: boundary-io: proves transient empty /api/model responses on a cold location retry until enabled providers arrive and then remap opencode/* to google/*
  test("retries transient empty model catalog on cold location before remapping", async () => {
    const responses: Array<LocalModelEntry[] | null> = [
      [],
      [{ id: "gemini-4-hydrogen", providerID: "google", enabled: false, variants: ["high"] }],
      [{ id: "gemini-4-hydrogen", providerID: "google", enabled: true, variants: ["low", "high"] }],
    ];
    let listCalls = 0;
    const sleeps: number[] = [];
    const setCalls: Array<{ sessionId: string; model: SessionModelRef; directory: string }> = [];

    const outcome = await applyLocalModelResolution({
      localClient: {
        listModels: async () => responses[Math.min(listCalls++, responses.length - 1)] ?? [],
        setModel: async (sessionId, model, directory) => {
          setCalls.push({ sessionId, model, directory });
        },
      },
      sessionId: SID,
      sessionInfo: {
        id: SID,
        model: { id: "gemini-4-hydrogen", providerID: "opencode", variant: "default" },
      },
      directory: "/repo/.worktrees/fresh",
      priorModel: null,
      retryDelaysMs: [10, 20, 30],
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    expect(listCalls).toBe(3);
    expect(sleeps).toEqual([10, 20]);
    expect(setCalls).toEqual([
      {
        sessionId: SID,
        model: { id: "gemini-4-hydrogen", providerID: "google", variant: "default" },
        directory: "/repo/.worktrees/fresh",
      },
    ]);
    expect(outcome).toEqual({
      modelRemap: {
        from: { id: "gemini-4-hydrogen", providerID: "opencode", variant: "default" },
        to: { id: "gemini-4-hydrogen", providerID: "google", variant: "default" },
      },
    });
  });

  // admits: boundary-io: proves persistent empty catalog terminates after bounded retries with a warning and does not retry when /api/model is absent (null)
  test("stops after bounded retries on persistently empty catalog and skips retries when catalog is null", async () => {
    let emptyCalls = 0;
    const emptySleeps: number[] = [];
    const emptyOutcome = await applyLocalModelResolution({
      localClient: {
        listModels: async () => {
          emptyCalls += 1;
          return [];
        },
        setModel: async () => {
          throw new Error("setModel should not run when catalog remains empty");
        },
      },
      sessionId: SID,
      sessionInfo: {
        id: SID,
        model: { id: "gemini-4-hydrogen", providerID: "opencode", variant: "default" },
      },
      directory: "/repo",
      priorModel: null,
      retryDelaysMs: [5, 10],
      sleep: async (ms) => {
        emptySleeps.push(ms);
      },
    });
    expect(emptyCalls).toBe(3);
    expect(emptySleeps).toEqual([5, 10]);
    expect(emptyOutcome.modelRemap).toBeUndefined();
    expect(emptyOutcome.modelWarning).toContain("opencode/gemini-4-hydrogen (default)");

    let nullCalls = 0;
    const nullSleeps: number[] = [];
    const restoredCalls: SessionModelRef[] = [];
    const nullOutcome = await applyLocalModelResolution({
      localClient: {
        listModels: async () => {
          nullCalls += 1;
          return null;
        },
        setModel: async (_sid, model) => {
          restoredCalls.push(model);
        },
      },
      sessionId: SID,
      sessionInfo: {
        id: SID,
        model: { id: "gemini-4-hydrogen", providerID: "opencode", variant: "high" },
      },
      directory: "/repo",
      priorModel: { id: "gemini-4-hydrogen", providerID: "google", variant: "high" },
      retryDelaysMs: [5, 10],
      sleep: async (ms) => {
        nullSleeps.push(ms);
      },
    });
    expect(nullCalls).toBe(1);
    expect(nullSleeps).toEqual([]);
    expect(restoredCalls).toEqual([{ id: "gemini-4-hydrogen", providerID: "google", variant: "high" }]);
    expect(nullOutcome.modelRemap?.to.providerID).toBe("google");
  });
});
