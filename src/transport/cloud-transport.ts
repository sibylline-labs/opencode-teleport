import {
  DEFAULT_CLOUD_BODY_MAX_BYTES,
  extractSessionModel,
  parseTeleportBundle,
  TeleportError,
  type RunId,
  type SessionId,
  type TeleportBundleV1,
} from "../core/index";
import { buildAttachCommand } from "../opencode/index";
import type { CloudFetch } from "./cloud-auth";
import {
  buildBearerHeaders,
  DEFAULT_CLOUD_API_URL,
  normalizeCloudApiUrl,
  resolveCloudToken,
} from "./cloud-credentials";
import {
  assertCloudGithubRemote,
  mapCloudProblem,
  parseAttachReply,
  parseExportReply,
  parseRunReply,
  parseTeleportReply,
  type CloudAttachReply,
  type CloudRunSummary,
} from "./cloud-protocol";
import type {
  PullBundleOptions,
  PushBundleOptions,
  PushBundleResult,
  RemoteStatusResult,
  RemoteTarget,
  TeleportTransport,
} from "./types";

const TELEPORT_PATH = "/v1/demeter/runs/teleport";
const PENDING_STATUSES = new Set(["queued", "forking", "granting", "settling"]);
const TRANSIENT_STATUSES = new Set([429, 502, 503, 504]);
const DEFAULT_POLL_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_POLL_INTERVAL_MS = 1000;

export interface CloudTransportOptions {
  readonly apiUrl?: string;
  readonly runId?: RunId;
  readonly bearerValue?: string;
  readonly env?: Record<string, string | undefined>;
  readonly fetchFn?: CloudFetch;
  readonly sleepFn?: (ms: number) => Promise<void>;
  readonly nowFn?: () => number;
  readonly pollTimeoutMs?: number;
  readonly pollIntervalMs?: number;
}

export class CloudTransport implements TeleportTransport {
  readonly kind = "cloud" as const;
  private readonly apiUrl: string;
  private readonly runId: RunId | undefined;
  private readonly explicitBearer: string | undefined;
  private readonly env: Record<string, string | undefined>;
  private readonly fetchFn: CloudFetch;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly nowFn: () => number;
  private readonly pollTimeoutMs: number;
  private readonly pollIntervalMs: number;

  constructor(options: CloudTransportOptions = {}) {
    this.env = options.env ?? process.env;
    this.apiUrl = normalizeCloudApiUrl(options.apiUrl ?? this.env["TELEPORT_CLOUD_URL"] ?? DEFAULT_CLOUD_API_URL);
    this.runId = options.runId;
    this.explicitBearer = options.bearerValue;
    this.fetchFn = options.fetchFn ?? fetch;
    this.sleepFn = options.sleepFn ?? ((ms) => Bun.sleep(ms));
    this.nowFn = options.nowFn ?? Date.now;
    this.pollTimeoutMs = options.pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  }

  static fromTarget(target: RemoteTarget): CloudTransport {
    return new CloudTransport({
      apiUrl: target.cloudApiUrl ?? target.url,
      ...(target.runId !== undefined ? { runId: target.runId } : {}),
      ...(target.cloudToken !== undefined ? { bearerValue: target.cloudToken } : {}),
    });
  }

  private getBearer(): string {
    return this.explicitBearer ?? resolveCloudToken(this.apiUrl, this.env, this.nowFn());
  }

  private async call(method: "GET" | "POST", path: string, bodyText?: string, runId?: RunId): Promise<unknown> {
    const requestUrl = `${this.apiUrl}${path}`;
    const headers = buildBearerHeaders(
      this.apiUrl,
      requestUrl,
      this.getBearer(),
      bodyText !== undefined ? { "Content-Type": "application/json" } : undefined,
    );
    let res: Response;
    try {
      res = await this.fetchFn(requestUrl, {
        method,
        headers,
        ...(bodyText !== undefined ? { body: bodyText } : {}),
        redirect: "manual",
      });
    } catch {
      throw new TeleportError("transport_error", `Unable to reach ${this.apiUrl}.`, {
        remoteUrl: this.apiUrl,
        ...(runId !== undefined ? { runId } : {}),
      });
    }
    if (res.status >= 300 && res.status < 400) {
      throw new TeleportError("auth_origin_mismatch", "Refused unexpected redirect on authenticated cloud call.", {
        remoteUrl: this.apiUrl,
        statusCode: res.status,
      });
    }
    let parsed: unknown = null;
    try {
      parsed = await res.json();
    } catch {
      parsed = null;
    }
    if (!res.ok) {
      throw mapCloudProblem(res.status, parsed, this.apiUrl, runId);
    }
    return parsed;
  }

  /** The upload body for `bundle`; throws when the cloud would refuse its remote or its size. */
  encodeBundle(bundle: TeleportBundleV1): string {
    assertCloudGithubRemote(bundle.repo.remote_url);
    const wireBody = JSON.stringify({
      version: bundle.version,
      repo: bundle.repo,
      git_bundle: bundle.git_bundle,
      worktree_patch: bundle.worktree_patch,
      untracked_archive: bundle.untracked_archive,
      session: bundle.session,
      lease: bundle.lease,
    });
    const bodyBytes = Buffer.byteLength(wireBody, "utf8");
    if (bodyBytes > DEFAULT_CLOUD_BODY_MAX_BYTES) {
      const sessionBytes = Buffer.byteLength(JSON.stringify(bundle.session), "utf8");
      const workspaceBytes = Math.max(0, bodyBytes - sessionBytes);
      const mb = (n: number) => (n / (1024 * 1024)).toFixed(1);
      if (workspaceBytes <= 1024 * 1024) {
        throw new TeleportError(
          "size_limit_exceeded",
          `Cloud teleport session transcript (${mb(sessionBytes)} MiB) exceeds 16 MiB limit. Run /compact in OpenCode and retry.`,
          { bytes: bodyBytes, limitBytes: DEFAULT_CLOUD_BODY_MAX_BYTES, reason: "cloud_session_size" },
        );
      }
      throw new TeleportError(
        "size_limit_exceeded",
        `Cloud teleport bundle (${mb(bodyBytes)} MiB: workspace ${mb(workspaceBytes)} MiB, session ${mb(sessionBytes)} MiB) exceeds 16 MiB limit.`,
        { bytes: bodyBytes, limitBytes: DEFAULT_CLOUD_BODY_MAX_BYTES, reason: "cloud_workspace_size" },
      );
    }
    return wireBody;
  }

  async pushBundle(bundle: TeleportBundleV1, options?: PushBundleOptions): Promise<PushBundleResult> {
    const wireBody = this.encodeBundle(bundle);
    const deadline = this.nowFn() + this.pollTimeoutMs;
    let lastStatus: string | undefined;
    while (true) {
      let raw: unknown;
      try {
        raw = await this.call("POST", TELEPORT_PATH, wireBody);
      } catch (err) {
        const status = err instanceof TeleportError ? err.details?.statusCode : undefined;
        if (status !== undefined && TRANSIENT_STATUSES.has(status) && this.nowFn() < deadline) {
          await this.sleepFn(this.pollIntervalMs);
          continue;
        }
        throw err;
      }

      const reply = parseTeleportReply(raw);
      if (reply.status !== lastStatus) {
        lastStatus = reply.status;
        options?.onStatus?.(reply.status, reply.run_id);
      }
      if (reply.status === "running" && reply.dat_token !== null) {
        return {
          sessionId: reply.session_id,
          runId: reply.run_id,
          remoteUrl: reply.attach_url,
          remoteDirectory: "",
          cloudApiUrl: this.apiUrl,
          headSha: bundle.repo.head_sha,
          leaseId: bundle.lease.lease_id,
          transport: "cloud",
          attachCommand: buildAttachCommand({ serverUrl: reply.attach_url, sessionId: reply.session_id }),
          attachPassword: reply.dat_token,
          ...(reply.dat_expires_at !== null ? { attachExpiresAt: reply.dat_expires_at } : {}),
        };
      }
      if (!PENDING_STATUSES.has(reply.status) && reply.status !== "running") {
        const reason = reply.error_code ?? reply.status;
        const model = extractSessionModel(bundle.session.info);
        const message =
          reply.error_code === "model_not_allowed"
            ? `Cloud run ${reply.run_id} refused the session model${model !== null ? ` (${model.providerID}/${model.id})` : ""}: not enabled in the cloud image. Switch to a supported model and retry.`
            : `Cloud run ${reply.run_id} ended with status '${reply.status}'${reply.error_code ? ` (${reply.error_code})` : ""} before becoming attachable.`;
        throw new TeleportError("cloud_run_failed", message, {
          runId: reply.run_id,
          remoteUrl: this.apiUrl,
          reason,
        });
      }
      if (this.nowFn() >= deadline) {
        throw new TeleportError("cloud_run_failed", `Timed out waiting for cloud run ${reply.run_id} to start.`, {
          runId: reply.run_id,
          remoteUrl: this.apiUrl,
          reason: "poll_timeout",
        });
      }
      await this.sleepFn(this.pollIntervalMs);
    }
  }

  async pullByRunId(runId: RunId, options?: PullBundleOptions): Promise<TeleportBundleV1> {
    const path = `/v1/demeter/runs/${runId}/export`;
    const deadline = this.nowFn() + this.pollTimeoutMs;
    while (true) {
      let raw: unknown;
      try {
        raw = await this.call("POST", path, undefined, runId);
      } catch (err) {
        const status = err instanceof TeleportError ? err.details?.statusCode : undefined;
        if (status !== undefined && TRANSIENT_STATUSES.has(status) && this.nowFn() < deadline) {
          await this.sleepFn(this.pollIntervalMs);
          continue;
        }
        throw err;
      }

      const reply = parseExportReply(raw);
      options?.onStatus?.(reply.status, reply.run_id);
      if (reply.bundle !== null) {
        return parseTeleportBundle(reply.bundle, options?.limits);
      }
      if (this.nowFn() >= deadline) {
        throw new TeleportError("cloud_run_failed", `Timed out waiting for cloud run ${runId} export.`, {
          runId,
          remoteUrl: this.apiUrl,
          reason: "export_timeout",
        });
      }
      await this.sleepFn(this.pollIntervalMs);
    }
  }

  /** Mints a fresh short-lived attach credential for an active cloud run via `POST /v1/demeter/runs/:id/attach`. */
  async mintAttachToken(runId: RunId): Promise<CloudAttachReply> {
    const raw = await this.call("POST", `/v1/demeter/runs/${runId}/attach`, undefined, runId);
    return parseAttachReply(raw, this.apiUrl, runId);
  }

  /** Reads a run's status and what it has spent of its budget. */
  async readRun(runId: RunId): Promise<CloudRunSummary> {
    return parseRunReply(await this.call("GET", `/v1/demeter/runs/${runId}`, undefined, runId));
  }

  async pullBundle(_sessionId: SessionId, options?: PullBundleOptions): Promise<TeleportBundleV1> {
    const runId = options?.runId ?? this.runId;
    if (runId === undefined) {
      throw new TeleportError(
        "config_missing",
        "Cloud pull requires a run ID (pass <runId> or push this session to cloud first).",
      );
    }
    return this.pullByRunId(runId, options);
  }

  async remoteStatus(): Promise<RemoteStatusResult> {
    throw new TeleportError("config_missing", "Use 'teleport status' for local lease state or view the run in Dash.");
  }
}
