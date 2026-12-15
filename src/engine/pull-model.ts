import {
  extractSessionModel,
  formatSessionModelRef,
  resolveLocalModel,
  resolveRestoredModel,
  type LocalModelEntry,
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

const DEFAULT_EMPTY_CATALOG_RETRY_DELAYS_MS: readonly number[] = [100, 200, 300, 400, 500, 500];

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hasEmptyVariant(info: SessionExportInfo): boolean {
  const raw = info["model"];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
  return (raw as Record<string, unknown>)["variant"] === "";
}

/**
 * OpenCode V2 returns an empty `/api/model` array on the first request after booting a new
 * location directory while providers initialize asynchronously (~150-300 ms). Retry briefly
 * until at least one enabled model appears so a cold-worktree pull still remaps cleanly.
 */
async function loadEnabledModelCatalog(
  localClient: Pick<OpenCodeServerClient, "listModels">,
  directory: string,
  retryDelaysMs: readonly number[],
  sleep: (ms: number) => Promise<void>,
): Promise<LocalModelEntry[] | null> {
  let catalog = await localClient.listModels(directory);
  for (const delayMs of retryDelaysMs) {
    if (catalog === null || catalog.some((entry) => entry.enabled)) {
      return catalog;
    }
    await sleep(delayMs);
    catalog = await localClient.listModels(directory);
  }
  return catalog;
}

/**
 * Resolves and applies local model remapping after `importSession` on pull:
 * queries `GET /api/model` on the target local OpenCode server, remaps unavailable providers
 * or drops unsupported variants via `POST /api/session/:id/model`, and returns structured
 * remap or warning metadata without aborting a completed pull when no local provider matches.
 */
export async function applyLocalModelResolution(params: {
  readonly localClient: Pick<OpenCodeServerClient, "listModels" | "setModel">;
  readonly sessionId: SessionId;
  readonly sessionInfo: SessionExportInfo;
  readonly directory: string;
  readonly priorModel: SessionModelRef | null | undefined;
  readonly retryDelaysMs?: readonly number[];
  readonly sleep?: (ms: number) => Promise<void>;
}): Promise<LocalModelOutcome> {
  const imported = extractSessionModel(params.sessionInfo);
  if (imported === null) return {};

  const catalog = await loadEnabledModelCatalog(
    params.localClient,
    params.directory,
    params.retryDelaysMs ?? DEFAULT_EMPTY_CATALOG_RETRY_DELAYS_MS,
    params.sleep ?? defaultSleep,
  );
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
