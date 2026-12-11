import {
  parseSessionExportPayload,
  parseSessionId,
  stitchSessionHistory,
  TeleportError,
  type SessionExportPayload,
  type SessionId,
  type SessionModelRef,
} from "../core/index";
import { buildOriginBoundHeaders, normalizeServerUrl, type OpenCodeServerConfig } from "./auth";
import { exportSessionViaCli } from "./cli-fallback";
import { parseActiveSessionIds, parseSessionList, type OpenCodeSessionSummary } from "./sessions";

export interface OpenCodeServerInfo {
  readonly version: string;
  readonly hostname?: string;
  readonly pid?: number;
}

export interface OpenCodeClientOptions extends OpenCodeServerConfig {
  readonly fetchImpl?: typeof fetch;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class OpenCodeServerClient {
  readonly baseUrl: string;
  private readonly config: OpenCodeServerConfig;
  private readonly fetchFn: typeof fetch;

  constructor(options: OpenCodeClientOptions) {
    this.baseUrl = normalizeServerUrl(options.url);
    this.config = {
      url: this.baseUrl,
      ...(options.password !== undefined ? { password: options.password } : {}),
      ...(options.username !== undefined ? { username: options.username } : {}),
    };
    this.fetchFn = options.fetchImpl ?? fetch;
  }

  private url(path: string, query?: Record<string, string>): string {
    const u = new URL(`${this.baseUrl}${path}`);
    if (query !== undefined) {
      for (const [k, v] of Object.entries(query)) {
        u.searchParams.set(k, v);
      }
    }
    return u.toString();
  }

  private async request(
    method: string,
    path: string,
    options?: { readonly query?: Record<string, string>; readonly body?: unknown },
  ): Promise<Response> {
    const reqUrl = this.url(path, options?.query);
    const extraHeaders: Record<string, string> =
      options?.body !== undefined ? { "content-type": "application/json" } : {};
    const headers = buildOriginBoundHeaders(this.config, reqUrl, extraHeaders);
    try {
      return await this.fetchFn(reqUrl, {
        method,
        headers,
        ...(options?.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      });
    } catch {
      throw new TeleportError("opencode_server_error", `Unable to reach OpenCode server at ${this.baseUrl}.`, {
        remoteUrl: this.baseUrl,
      });
    }
  }

  async info(): Promise<OpenCodeServerInfo> {
    const res = await this.request("GET", "/api/info");
    if (!res.ok) {
      throw new TeleportError("opencode_server_error", `GET /api/info failed with HTTP ${res.status}.`, {
        remoteUrl: this.baseUrl,
        statusCode: res.status,
      });
    }
    const raw: unknown = await res.json();
    if (!isRecord(raw) || typeof raw["version"] !== "string") {
      throw new TeleportError("opencode_server_error", "Unexpected /api/info payload.");
    }
    return {
      version: raw["version"],
      ...(typeof raw["hostname"] === "string" ? { hostname: raw["hostname"] } : {}),
      ...(typeof raw["pid"] === "number" ? { pid: raw["pid"] } : {}),
    };
  }

  async quiesce(sessionId: SessionId, directory: string): Promise<{ readonly interrupted: boolean }> {
    const intRes = await this.request("POST", `/api/session/${sessionId}/interrupt`, {
      query: { resume: "false", directory },
    });
    if (intRes.status === 404) {
      throw new TeleportError("session_not_found", `Session ${sessionId} not found on ${this.baseUrl}.`, {
        sessionId,
        remoteUrl: this.baseUrl,
        statusCode: 404,
      });
    }
    if (!intRes.ok) {
      throw new TeleportError(
        "opencode_server_error",
        `Interrupt failed for ${sessionId} with HTTP ${intRes.status}.`,
        { sessionId, remoteUrl: this.baseUrl, statusCode: intRes.status },
      );
    }
    const intBody: unknown = await intRes.json();
    const interrupted = isRecord(intBody) && intBody["interrupted"] === true;

    const waitRes = await this.request("POST", `/api/experimental/session/${sessionId}/wait`, {
      query: { directory },
    });
    if (!waitRes.ok) {
      throw new TeleportError(
        "opencode_server_error",
        `Wait for idle failed for ${sessionId} with HTTP ${waitRes.status}.`,
        { sessionId, remoteUrl: this.baseUrl, statusCode: waitRes.status },
      );
    }
    return { interrupted };
  }

  async exportSession(sessionId: SessionId, directory: string): Promise<SessionExportPayload> {
    const res = await this.request("GET", `/api/experimental/session/${sessionId}/export`, {
      query: { directory },
    });
    if (res.status === 404) {
      const bodyText = await res.text();
      if (bodyText.includes("SessionNotFoundError")) {
        throw new TeleportError("session_not_found", `Session ${sessionId} not found on ${this.baseUrl}.`, {
          sessionId,
          remoteUrl: this.baseUrl,
          statusCode: 404,
        });
      }
      return exportSessionViaCli(this.config, sessionId, directory);
    }
    if (!res.ok) {
      throw new TeleportError(
        "opencode_server_error",
        `Export failed for ${sessionId} with HTTP ${res.status}.`,
        { sessionId, remoteUrl: this.baseUrl, statusCode: res.status },
      );
    }
    const raw: unknown = await res.json();
    const payload = isRecord(raw) && "data" in raw ? raw["data"] : raw;
    return parseSessionExportPayload(payload);
  }

  async deleteSession(sessionId: SessionId, directory: string): Promise<void> {
    const res = await this.request("DELETE", `/api/session/${sessionId}`, { query: { directory } });
    if (!res.ok && res.status !== 404) {
      throw new TeleportError(
        "opencode_server_error",
        `Delete session ${sessionId} failed with HTTP ${res.status}.`,
        { sessionId, remoteUrl: this.baseUrl, statusCode: res.status },
      );
    }
  }

  private async postImportRaw(payload: SessionExportPayload, directory: string): Promise<Response> {
    return this.request("POST", "/api/experimental/session/import", {
      body: { info: payload.info, messages: payload.messages, location: { directory } },
    });
  }

  async importSession(
    payload: SessionExportPayload,
    directory: string,
    options?: { readonly replaceExisting?: boolean },
  ): Promise<SessionId> {
    const validated = parseSessionExportPayload(payload);
    const sessionId = validated.info.id;
    let res = await this.postImportRaw(validated, directory);

    if (res.status === 409 && options?.replaceExisting) {
      const backup = await this.exportSession(sessionId, directory);
      const { session: merged } = stitchSessionHistory(backup, validated);
      await this.deleteSession(sessionId, directory);
      res = await this.postImportRaw(merged, directory);
      if (!res.ok) {
        // Restore prior local transcript so no session data is lost on failed replacement
        await this.postImportRaw(backup, directory);
        throw new TeleportError(
          "opencode_server_error",
          `Session replace-import failed with HTTP ${res.status}; previous local session restored.`,
          { sessionId, remoteUrl: this.baseUrl, statusCode: res.status },
        );
      }
    }

    if (!res.ok) {
      throw new TeleportError(
        "opencode_server_error",
        `Session import failed for ${sessionId} with HTTP ${res.status}.`,
        { sessionId, remoteUrl: this.baseUrl, statusCode: res.status },
      );
    }

    const raw: unknown = await res.json();
    const data = isRecord(raw) && isRecord(raw["data"]) ? raw["data"] : raw;
    const importedId = isRecord(data) ? data["id"] : undefined;
    return parseSessionId(importedId, "imported session id");
  }

  async setModel(sessionId: SessionId, model: SessionModelRef, directory: string): Promise<void> {
    const res = await this.request("POST", `/api/session/${sessionId}/model`, {
      query: { directory },
      body: { model },
    });
    if (!res.ok) {
      throw new TeleportError(
        "opencode_server_error",
        `Setting model on session ${sessionId} failed with HTTP ${res.status}.`,
        { sessionId, remoteUrl: this.baseUrl, statusCode: res.status },
      );
    }
  }

  async sendPrompt(sessionId: SessionId, text: string, directory?: string): Promise<void> {
    const res = await this.request("POST", `/api/session/${sessionId}/prompt`, {
      ...(directory !== undefined && directory.length > 0 ? { query: { directory } } : {}),
      body: { text },
    });
    if (!res.ok) {
      throw new TeleportError(
        "opencode_server_error",
        `Sending prompt to session ${sessionId} failed with HTTP ${res.status}.`,
        { sessionId, remoteUrl: this.baseUrl, statusCode: res.status },
      );
    }
  }

  async listActiveSessionIds(): Promise<Set<SessionId>> {
    const res = await this.request("GET", "/api/session/active");
    if (!res.ok) return new Set();
    const raw: unknown = await res.json().catch(() => null);
    return parseActiveSessionIds(raw);
  }

  async isSessionActive(sessionId: SessionId): Promise<boolean> {
    return (await this.listActiveSessionIds()).has(sessionId);
  }

  async listSessions(limit = 50): Promise<OpenCodeSessionSummary[]> {
    const [activeIds, res] = await Promise.all([
      this.listActiveSessionIds(),
      this.request("GET", "/api/session", { query: { limit: String(limit) } }),
    ]);
    if (!res.ok) return [];
    const raw: unknown = await res.json().catch(() => null);
    return parseSessionList(raw, activeIds);
  }

  async callPluginRpc(
    rpcId: string,
    method: string,
    input: Record<string, unknown>,
    directory: string,
  ): Promise<unknown> {
    const res = await this.request("POST", `/api/rpc/${encodeURIComponent(rpcId)}/${encodeURIComponent(method)}`, {
      query: { directory },
      body: { input },
    });
    const raw: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const dataObj = isRecord(raw) && isRecord(raw["data"]) ? raw["data"] : undefined;
      const reason =
        isRecord(raw) && typeof raw["code"] === "string"
          ? raw["code"]
          : isRecord(raw) && typeof raw["error"] === "string"
            ? raw["error"]
            : isRecord(raw) && typeof raw["name"] === "string"
              ? raw["name"]
              : undefined;
      const msg =
        isRecord(raw) && typeof raw["message"] === "string"
          ? raw["message"]
          : dataObj !== undefined && typeof dataObj["message"] === "string"
            ? dataObj["message"]
            : reason ?? `HTTP ${res.status}`;
      throw new TeleportError("transport_error", `Plugin RPC ${rpcId}.${method} failed: ${msg}`, {
        remoteUrl: this.baseUrl,
        statusCode: res.status,
        ...(reason !== undefined ? { reason } : {}),
      });
    }
    if (!isRecord(raw) || !("output" in raw)) {
      throw new TeleportError("transport_error", `Plugin RPC ${rpcId}.${method} returned unexpected response.`);
    }
    return raw["output"];
  }
}
