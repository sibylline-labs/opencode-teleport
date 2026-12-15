import {
  extractSessionModel,
  formatSessionModelRef,
  resolveLocalModel,
  resolveRestoredModel,
  type ModelRemapInfo,
  type SessionExportInfo,
  type SessionId,
  type SessionModelRef,
} from "../core/index";
import type { OpenCodeServerClient } from "../opencode/index";

export interface LocalModelOutcome {
  readonly modelRemap?: ModelRemapInfo;
  readonly modelWarning?: string;
}

function hasEmptyVariant(info: SessionExportInfo): boolean {
  const raw = info["model"];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
  return (raw as Record<string, unknown>)["variant"] === "";
}

/**
 * Resolves and applies local model remapping after `importSession` on pull:
 * queries `GET /api/model` on the target local OpenCode server, remaps unavailable providers
 * or drops unsupported variants via `POST /api/session/:id/model`, and returns structured
 * remap or warning metadata without aborting a completed pull when no local provider matches.
 */
export async function applyLocalModelResolution(params: {
  readonly localClient: OpenCodeServerClient;
  readonly sessionId: SessionId;
  readonly sessionInfo: SessionExportInfo;
  readonly directory: string;
  readonly priorModel: SessionModelRef | null | undefined;
}): Promise<LocalModelOutcome> {
  const imported = extractSessionModel(params.sessionInfo);
  if (imported === null) return {};

  const catalog = await params.localClient.listModels(params.directory);
  if (catalog === null) {
    const restored = resolveRestoredModel(params.priorModel, imported);
    if (restored === null) return {};
    await params.localClient.setModel(params.sessionId, restored, params.directory);
    return { modelRemap: { from: imported, to: restored } };
  }

  const effectiveModel: SessionModelRef = hasEmptyVariant(params.sessionInfo)
    ? { ...imported, variant: "" }
    : imported;
  const resolution = resolveLocalModel(effectiveModel, catalog, {
    ...(params.priorModel !== undefined ? { priorModel: params.priorModel } : {}),
  });

  if (resolution.kind === "keep") return {};
  if (resolution.kind === "remap") {
    await params.localClient.setModel(params.sessionId, resolution.model, params.directory);
    return { modelRemap: { from: imported, to: resolution.model } };
  }

  const label = formatSessionModelRef(imported);
  const modelWarning =
    resolution.reason === "ambiguous"
      ? `Session model ${label} is unavailable locally and matches multiple enabled providers; resume with --model <provider>/<model>.`
      : `Session model ${label} is unavailable on the local OpenCode server; resume with --model <provider>/<model>.`;
  return { modelWarning };
}
