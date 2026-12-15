// admits: algorithmic: pins resolveLocalModel provider selection, variant compatibility, prior-handoff restoration, disabled filtering, and ambiguity rejection branches that types cannot enforce
import { describe, expect, test } from "bun:test";
import {
  formatModelRemap,
  formatSessionModelRef,
  resolveLocalModel,
  type LocalModelEntry,
} from "../../src/core/index";

const CATALOG: readonly LocalModelEntry[] = [
  { id: "gemini-4-hydrogen", providerID: "google", enabled: true, variants: ["low", "medium", "high", "xhigh"] },
  { id: "gemini-4-hydrogen", providerID: "openrouter", enabled: true, variants: ["low", "medium", "high"] },
  { id: "gemini-4-neon", providerID: "opencode", enabled: true, variants: ["low", "medium", "high", "xhigh"] },
  { id: "gemini-4-neon", providerID: "google", enabled: true, variants: ["low", "medium", "high", "xhigh"] },
  { id: "claude-opus-4-6", providerID: "anthropic", enabled: true, variants: ["medium", "high"] },
  { id: "claude-opus-4-6", providerID: "amazon-bedrock", enabled: true, variants: ["medium", "high"] },
  { id: "claude-opus-4-6", providerID: "opencode", enabled: false, variants: ["medium", "high", "xhigh"] },
  { id: "plain-model", providerID: "google", enabled: true, variants: [] },
  { id: "custom-local", providerID: "ollama", enabled: true, variants: ["fast"] },
  { id: "shared-model", providerID: "vertex", enabled: true, variants: ["high"] },
  { id: "shared-model", providerID: "bedrock", enabled: true, variants: ["high"] },
  { id: "disabled-only", providerID: "google", enabled: false, variants: ["high"] },
];

describe("resolveLocalModel", () => {
  // admits: algorithmic: keeps an already-enabled exact (providerID, id) match only when its variant is undefined, "default", or listed on the catalog entry, and drops unsupported or empty variants via same-provider remap
  test("keeps enabled exact matches with supported variants and drops unsupported or empty variants", () => {
    expect(
      resolveLocalModel({ id: "gemini-4-hydrogen", providerID: "google", variant: "xhigh" }, CATALOG),
    ).toEqual({ kind: "keep" });

    expect(resolveLocalModel({ id: "gemini-4-hydrogen", providerID: "google" }, CATALOG)).toEqual({
      kind: "keep",
    });

    expect(
      resolveLocalModel({ id: "plain-model", providerID: "google", variant: "default" }, CATALOG),
    ).toEqual({ kind: "keep" });

    expect(
      resolveLocalModel({ id: "claude-opus-4-6", providerID: "anthropic", variant: "xhigh" }, CATALOG),
    ).toEqual({
      kind: "remap",
      from: { id: "claude-opus-4-6", providerID: "anthropic", variant: "xhigh" },
      model: { id: "claude-opus-4-6", providerID: "anthropic" },
    });

    expect(
      resolveLocalModel({ id: "gemini-4-hydrogen", providerID: "google", variant: "" }, CATALOG),
    ).toEqual({
      kind: "remap",
      from: { id: "gemini-4-hydrogen", providerID: "google", variant: "" },
      model: { id: "gemini-4-hydrogen", providerID: "google" },
    });
  });

  // admits: algorithmic: remaps unavailable cloud provider onto preferred direct local provider or sole enabled provider, preserving supported variant and dropping unsupported variant
  test("remaps unavailable provider to local direct or sole provider with variant preservation and drop", () => {
    // opencode/gemini-4-hydrogen -> google/gemini-4-hydrogen (preferred direct provider beats openrouter, keeps xhigh)
    expect(
      resolveLocalModel({ id: "gemini-4-hydrogen", providerID: "opencode", variant: "xhigh" }, CATALOG),
    ).toEqual({
      kind: "remap",
      from: { id: "gemini-4-hydrogen", providerID: "opencode", variant: "xhigh" },
      model: { id: "gemini-4-hydrogen", providerID: "google", variant: "xhigh" },
    });

    // opencode/claude-opus-4-6 is disabled locally -> remaps to anthropic (beats amazon-bedrock) and drops unsupported xhigh
    expect(
      resolveLocalModel({ id: "claude-opus-4-6", providerID: "opencode", variant: "xhigh" }, CATALOG),
    ).toEqual({
      kind: "remap",
      from: { id: "claude-opus-4-6", providerID: "opencode", variant: "xhigh" },
      model: { id: "claude-opus-4-6", providerID: "anthropic" },
    });

    // Sole enabled non-preferred provider (ollama) is selected unambiguously
    expect(
      resolveLocalModel({ id: "custom-local", providerID: "opencode", variant: "fast" }, CATALOG),
    ).toEqual({
      kind: "remap",
      from: { id: "custom-local", providerID: "opencode", variant: "fast" },
      model: { id: "custom-local", providerID: "ollama", variant: "fast" },
    });
  });

  // admits: algorithmic: restores an enabled pre-handoff local provider even when cloud provider is also enabled locally, validating variant and falling back if prior provider is now disabled
  test("prefers enabled pre-handoff priorModel provider and validates its variant", () => {
    // Both opencode/gemini-4-neon and google/gemini-4-neon are enabled; priorModel restores google
    expect(
      resolveLocalModel(
        { id: "gemini-4-neon", providerID: "opencode", variant: "high" },
        CATALOG,
        { priorModel: { id: "gemini-4-neon", providerID: "google", variant: "xhigh" } },
      ),
    ).toEqual({
      kind: "remap",
      from: { id: "gemini-4-neon", providerID: "opencode", variant: "high" },
      model: { id: "gemini-4-neon", providerID: "google", variant: "high" },
    });

    // When imported dropped variant, inherit priorModel variant if supported
    expect(
      resolveLocalModel(
        { id: "gemini-4-neon", providerID: "opencode" },
        CATALOG,
        { priorModel: { id: "gemini-4-neon", providerID: "google", variant: "xhigh" } },
      ),
    ).toEqual({
      kind: "remap",
      from: { id: "gemini-4-neon", providerID: "opencode" },
      model: { id: "gemini-4-neon", providerID: "google", variant: "xhigh" },
    });

    // Unsupported imported variant is dropped rather than sent to prior provider
    expect(
      resolveLocalModel(
        { id: "gemini-4-neon", providerID: "opencode", variant: "bogus" },
        CATALOG,
        { priorModel: { id: "gemini-4-neon", providerID: "google", variant: "xhigh" } },
      ),
    ).toEqual({
      kind: "remap",
      from: { id: "gemini-4-neon", providerID: "opencode", variant: "bogus" },
      model: { id: "gemini-4-neon", providerID: "google" },
    });

    // If prior provider is no longer enabled locally, falls through to normal catalog resolution
    expect(
      resolveLocalModel(
        { id: "gemini-4-hydrogen", providerID: "opencode", variant: "high" },
        CATALOG,
        { priorModel: { id: "gemini-4-hydrogen", providerID: "vertex", variant: "high" } },
      ),
    ).toEqual({
      kind: "remap",
      from: { id: "gemini-4-hydrogen", providerID: "opencode", variant: "high" },
      model: { id: "gemini-4-hydrogen", providerID: "google", variant: "high" },
    });
  });

  // admits: algorithmic: returns structured unavailable result for missing, disabled-only, or ambiguous multi-provider matches without guessing
  test("returns unavailable for missing, disabled-only, and ambiguous multi-provider models", () => {
    expect(resolveLocalModel({ id: "unknown-model", providerID: "opencode" }, CATALOG)).toEqual({
      kind: "unavailable",
      model: { id: "unknown-model", providerID: "opencode" },
      reason: "not_found",
    });

    expect(resolveLocalModel({ id: "disabled-only", providerID: "opencode", variant: "high" }, CATALOG)).toEqual({
      kind: "unavailable",
      model: { id: "disabled-only", providerID: "opencode", variant: "high" },
      reason: "not_found",
    });

    expect(resolveLocalModel({ id: "shared-model", providerID: "opencode", variant: "high" }, CATALOG)).toEqual({
      kind: "unavailable",
      model: { id: "shared-model", providerID: "opencode", variant: "high" },
      reason: "ambiguous",
    });

    // Two preferred providers serving the same id are also refused as ambiguous
    const dualPreferred: readonly LocalModelEntry[] = [
      { id: "dual-model", providerID: "google", enabled: true, variants: [] },
      { id: "dual-model", providerID: "anthropic", enabled: true, variants: [] },
    ];
    expect(resolveLocalModel({ id: "dual-model", providerID: "opencode" }, dualPreferred)).toEqual({
      kind: "unavailable",
      model: { id: "dual-model", providerID: "opencode" },
      reason: "ambiguous",
    });
  });

  // admits: algorithmic: verifies human-readable formatting for provider remaps and variant resets to default
  test("formats model references and remap transitions clearly", () => {
    expect(formatSessionModelRef({ id: "gemini-4-hydrogen", providerID: "google", variant: "xhigh" })).toBe(
      "google/gemini-4-hydrogen (xhigh)",
    );
    expect(
      formatModelRemap({
        from: { id: "gemini-4-hydrogen", providerID: "opencode", variant: "xhigh" },
        to: { id: "gemini-4-hydrogen", providerID: "google", variant: "xhigh" },
      }),
    ).toBe("opencode/gemini-4-hydrogen (xhigh) -> google/gemini-4-hydrogen (xhigh)");
    expect(
      formatModelRemap({
        from: { id: "claude-opus-4-6", providerID: "opencode", variant: "xhigh" },
        to: { id: "claude-opus-4-6", providerID: "anthropic" },
      }),
    ).toBe("opencode/claude-opus-4-6 (xhigh) -> anthropic/claude-opus-4-6 (default)");
  });
});
