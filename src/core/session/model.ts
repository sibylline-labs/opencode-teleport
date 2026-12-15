import type { SessionModelRef } from "../types/bundle";

/** One model entry returned by an OpenCode server's `GET /api/model` catalog. */
export interface LocalModelEntry {
  readonly id: string;
  readonly providerID: string;
  readonly enabled: boolean;
  readonly variants: readonly string[];
}

/** Describes a model provider or variant remapping applied after importing a session locally. */
export interface ModelRemapInfo {
  readonly from: SessionModelRef;
  readonly to: SessionModelRef;
}

/** Result of resolving an imported session's model against the local OpenCode model catalog. */
export type LocalModelResolution =
  | { readonly kind: "keep" }
  | { readonly kind: "remap"; readonly from: SessionModelRef; readonly model: SessionModelRef }
  | {
      readonly kind: "unavailable";
      readonly model: SessionModelRef;
      readonly reason: "not_found" | "ambiguous";
    };

export interface ResolveLocalModelOptions {
  /** Pre-handoff local model recorded on push, preferred when still enabled locally. */
  readonly priorModel?: SessionModelRef | null;
  /** Direct local providers preferred over aggregators when multiple enabled providers serve one model id. */
  readonly preferredProviders?: readonly string[];
}

export const PREFERRED_LOCAL_PROVIDERS: readonly string[] = ["google", "anthropic", "openai"];

function variantSupported(variant: string | undefined, entry: LocalModelEntry): boolean {
  return variant === undefined || variant === "default" || entry.variants.includes(variant);
}

/**
 * Resolves an imported session's model against the local OpenCode server's enabled model catalog
 * (symmetric counterpart to cloud-side model remapping):
 *  - If a pre-handoff `priorModel` matches `id` under a different provider that is enabled locally,
 *    prefer restoring that provider (validating the variant against the catalog).
 *  - If `(providerID, id)` is enabled locally, keep it when its variant is supported, or remap
 *    same-provider without `variant` so OpenCode resets to `"default"`.
 *  - Else if `id` is enabled under a sole local provider or a unique preferred direct local provider,
 *    remap `providerID` while preserving supported `variant` (or dropping unsupported `variant`).
 *  - Else return `{ kind: "unavailable" }` so the caller warns rather than silently downgrading.
 */
export function resolveLocalModel(
  sessionModel: SessionModelRef,
  catalog: readonly LocalModelEntry[],
  options?: ResolveLocalModelOptions,
): LocalModelResolution {
  const enabled = catalog.filter((entry) => entry.enabled);

  const prior = options?.priorModel;
  if (prior != null && prior.id === sessionModel.id && prior.providerID !== sessionModel.providerID) {
    const priorEntry = enabled.find(
      (entry) => entry.providerID === prior.providerID && entry.id === prior.id,
    );
    if (priorEntry !== undefined) {
      const candidateVariant = sessionModel.variant !== undefined ? sessionModel.variant : prior.variant;
      const keepVariant =
        candidateVariant !== undefined &&
        candidateVariant.length > 0 &&
        variantSupported(candidateVariant, priorEntry);
      return {
        kind: "remap",
        from: sessionModel,
        model: {
          id: priorEntry.id,
          providerID: priorEntry.providerID,
          ...(keepVariant ? { variant: candidateVariant } : {}),
        },
      };
    }
  }

  const same = enabled.find(
    (entry) => entry.providerID === sessionModel.providerID && entry.id === sessionModel.id,
  );
  if (same !== undefined) {
    if (variantSupported(sessionModel.variant, same)) {
      return { kind: "keep" };
    }
    return {
      kind: "remap",
      from: sessionModel,
      model: { id: same.id, providerID: same.providerID },
    };
  }

  const matches = enabled.filter((entry) => entry.id === sessionModel.id);
  if (matches.length === 0) {
    return { kind: "unavailable", model: sessionModel, reason: "not_found" };
  }

  const preferred = options?.preferredProviders ?? PREFERRED_LOCAL_PROVIDERS;
  const target =
    matches.length === 1
      ? matches[0]
      : (() => {
          const preferredMatches = matches.filter((entry) => preferred.includes(entry.providerID));
          return preferredMatches.length === 1 ? preferredMatches[0] : undefined;
        })();
  if (target === undefined) {
    return { kind: "unavailable", model: sessionModel, reason: "ambiguous" };
  }

  const keepVariant =
    sessionModel.variant !== undefined &&
    sessionModel.variant.length > 0 &&
    variantSupported(sessionModel.variant, target);
  return {
    kind: "remap",
    from: sessionModel,
    model: {
      id: target.id,
      providerID: target.providerID,
      ...(keepVariant ? { variant: sessionModel.variant } : {}),
    },
  };
}

export function formatSessionModelRef(model: SessionModelRef): string {
  const base = `${model.providerID}/${model.id}`;
  if (model.variant === undefined || model.variant.length === 0) return base;
  return `${base} (${model.variant})`;
}

export function formatModelRemap(remap: ModelRemapInfo): string {
  const fromStr = formatSessionModelRef(remap.from);
  const resetToDefault =
    remap.to.variant === undefined &&
    ((remap.from.variant !== undefined && remap.from.variant.length > 0) ||
      (remap.from.providerID === remap.to.providerID && remap.from.id === remap.to.id));
  const toStr = resetToDefault
    ? `${remap.to.providerID}/${remap.to.id} (default)`
    : formatSessionModelRef(remap.to);
  return `${fromStr} -> ${toStr}`;
}
