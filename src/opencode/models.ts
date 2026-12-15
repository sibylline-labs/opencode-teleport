import { TeleportError, type LocalModelEntry } from "../core/index";

export interface OpenCodeServerInfo {
  readonly version: string;
  readonly hostname?: string;
  readonly pid?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validates an untrusted `GET /api/info` response payload. */
export function parseServerInfo(raw: unknown): OpenCodeServerInfo {
  if (!isRecord(raw) || typeof raw["version"] !== "string") {
    throw new TeleportError("opencode_server_error", "Unexpected /api/info payload.");
  }
  return {
    version: raw["version"],
    ...(typeof raw["hostname"] === "string" ? { hostname: raw["hostname"] } : {}),
    ...(typeof raw["pid"] === "number" ? { pid: raw["pid"] } : {}),
  };
}

/**
 * Decodes an untrusted `GET /api/model` response (`{ data: [...] }` or bare array) into minimal
 * `{ id, providerID, enabled, variants }` entries. Extra fields (such as provider `settings` / keys)
 * are discarded so credentials never cross the parser boundary. Returns `null` when the payload
 * does not carry a model array.
 */
export function parseModelCatalog(raw: unknown): LocalModelEntry[] | null {
  const list = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw["data"])
      ? raw["data"]
      : null;
  if (list === null) return null;

  const entries: LocalModelEntry[] = [];
  for (const item of list) {
    if (!isRecord(item)) continue;
    const id = item["id"];
    const providerID = item["providerID"];
    const enabled = item["enabled"];
    if (typeof id !== "string" || id.length === 0) continue;
    if (typeof providerID !== "string" || providerID.length === 0) continue;
    if (typeof enabled !== "boolean") continue;
    const rawVariants = Array.isArray(item["variants"]) ? item["variants"] : [];
    const variants: string[] = [];
    for (const v of rawVariants) {
      if (typeof v === "string" && v.length > 0) {
        variants.push(v);
      } else if (isRecord(v) && typeof v["id"] === "string" && v["id"].length > 0) {
        variants.push(v["id"]);
      }
    }
    entries.push({ id, providerID, enabled, variants });
  }
  return entries;
}

/** Extracts bounded error metadata from a failed OpenCode plugin RPC JSON body. */
export function parsePluginRpcError(
  raw: unknown,
  status: number,
): { readonly message: string; readonly reason?: string } {
  const dataObj = isRecord(raw) && isRecord(raw["data"]) ? raw["data"] : undefined;
  const reason =
    isRecord(raw) && typeof raw["code"] === "string"
      ? raw["code"]
      : isRecord(raw) && typeof raw["error"] === "string"
        ? raw["error"]
        : isRecord(raw) && typeof raw["name"] === "string"
          ? raw["name"]
          : undefined;
  const message =
    isRecord(raw) && typeof raw["message"] === "string"
      ? raw["message"]
      : dataObj !== undefined && typeof dataObj["message"] === "string"
        ? dataObj["message"]
        : reason ?? `HTTP ${status}`;
  return { message, ...(reason !== undefined ? { reason } : {}) };
}
