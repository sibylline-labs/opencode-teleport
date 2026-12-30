import {
  DEFAULT_CLOUD_BODY_MAX_BYTES,
  parseRunId,
  parseSessionId,
  TeleportError,
  type RunId,
  type SessionId,
} from "../core/index";
import { normalizeCloudApiUrl } from "./cloud-credentials";

const GITHUB_REMOTE_RE =
  /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+?)(?:\.git)?\/?$/;

export interface CloudTeleportReply {
  readonly run_id: RunId;
  readonly session_id: SessionId;
  readonly status: string;
  readonly attach_url: string;
  readonly dat_token: string | null;
  readonly dat_expires_at: string | null;
  readonly error_code?: string | null;
}

export interface CloudExportReply {
  readonly run_id: RunId;
  readonly status: string;
  readonly bundle: unknown;
}

export interface CloudAttachReply {
  readonly attach_url: string;
  readonly attach_password: string;
  readonly expires_at: string;
}

export interface CloudRunSummary {
  readonly status: string;
  readonly spentUsd: number;
  readonly budgetUsd: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The lowercase `owner/repo` a github.com remote names, or null for any other URL. */
export function githubRepoOf(remoteUrl: string | null): string | null {
  return remoteUrl === null ? null : (GITHUB_REMOTE_RE.exec(remoteUrl)?.[1]?.toLowerCase() ?? null);
}

export function assertCloudGithubRemote(remoteUrl: string | null): string {
  const repo = githubRepoOf(remoteUrl);
  if (repo === null) {
    throw new TeleportError(
      "invalid_bundle",
      "Sibylline Cloud requires a github.com git origin remote without embedded credentials.",
      { reason: "github_remote_required" },
    );
  }
  return repo;
}

export function mapCloudProblem(status: number, body: unknown, apiUrl: string, runId?: RunId): TeleportError {
  const code = isRecord(body) && typeof body["code"] === "string" ? body["code"] : undefined;
  const detail = isRecord(body) && typeof body["detail"] === "string" ? body["detail"] : undefined;
  const reason = isRecord(body) && typeof body["reason"] === "string" ? body["reason"] : code;
  const meta = {
    remoteUrl: apiUrl,
    statusCode: status,
    ...(runId !== undefined ? { runId } : {}),
    ...(reason !== undefined ? { reason } : {}),
  };

  if (status === 401 || code === "invalid_token") {
    return new TeleportError("auth_required", "Cloud authentication rejected. Run 'teleport login'.", meta);
  }
  if (status === 402 || code === "entitlement_lapsed") {
    return new TeleportError(
      "entitlement_required",
      detail ?? "Organization cloud entitlement has lapsed.",
      meta,
    );
  }
  if (status === 403) {
    return new TeleportError(
      "auth_failed",
      detail ?? `Cloud authorization refused (${code ?? "forbidden"}).`,
      meta,
    );
  }
  if (status === 409 && code === "session_held") {
    return new TeleportError(
      "lease_conflict",
      detail ?? "Session is already held by another active cloud run.",
      meta,
    );
  }
  if (status === 413 || code === "bundle_too_large") {
    return new TeleportError(
      "size_limit_exceeded",
      `Teleport bundle exceeds the ${DEFAULT_CLOUD_BODY_MAX_BYTES}-byte cloud upload limit.`,
      { ...meta, limitBytes: DEFAULT_CLOUD_BODY_MAX_BYTES },
    );
  }
  if (status === 422 || code === "bundle_secret_found") {
    const part = isRecord(body) && typeof body["part"] === "string" ? body["part"] : "bundle";
    const rule = isRecord(body) && typeof body["rule"] === "string" ? body["rule"] : "cloud_scanner";
    return new TeleportError(
      "secret_detected",
      `Cloud secret scanner refused bundle (${part}: ${rule}).`,
      { ...meta, rejected: { secrets: [{ path: part, ruleId: rule, reason: "Refused by cloud secret scanner" }] } },
    );
  }
  if (status === 400 || code === "bundle_invalid") {
    return new TeleportError("invalid_bundle", detail ?? "Cloud rejected bundle payload as invalid.", meta);
  }
  if (status === 404 || status === 409) {
    return new TeleportError("cloud_run_failed", detail ?? `Cloud run operation refused (${code ?? status}).`, meta);
  }
  return new TeleportError("transport_error", detail ?? `Cloud API request failed (HTTP ${status}).`, meta);
}

export function parseTeleportReply(raw: unknown): CloudTeleportReply {
  if (!isRecord(raw)) {
    throw new TeleportError("transport_error", "Cloud teleport response was not a JSON object.");
  }
  const status = raw["status"];
  const attachUrl = raw["attach_url"];
  const datVal = raw["dat_token"];
  const datExp = raw["dat_expires_at"];
  if (
    typeof status !== "string" ||
    typeof attachUrl !== "string" ||
    (datVal !== null && typeof datVal !== "string") ||
    (datExp !== null && typeof datExp !== "string")
  ) {
    throw new TeleportError("transport_error", "Cloud teleport response missed required fields.");
  }
  const errorCode = raw["error_code"];
  return {
    run_id: parseRunId(raw["run_id"], "run_id"),
    session_id: parseSessionId(raw["session_id"], "session_id"),
    status,
    attach_url: normalizeCloudApiUrl(attachUrl),
    dat_token: datVal,
    dat_expires_at: datExp,
    ...(typeof errorCode === "string" && errorCode.length > 0 ? { error_code: errorCode } : {}),
  };
}

export function parseExportReply(raw: unknown): CloudExportReply {
  if (!isRecord(raw) || typeof raw["status"] !== "string" || !("bundle" in raw)) {
    throw new TeleportError("transport_error", "Cloud export response missed required fields.");
  }
  return {
    run_id: parseRunId(raw["run_id"], "run_id"),
    status: raw["status"],
    bundle: raw["bundle"],
  };
}

export function parseRunReply(raw: unknown): CloudRunSummary {
  const { status, spent_micro_usd: spent, budget_micro_usd: budget } = isRecord(raw) ? raw : {};
  if (typeof status !== "string" || typeof spent !== "number" || typeof budget !== "number") {
    throw new TeleportError("transport_error", "Cloud run response missed required fields.");
  }
  return { status, spentUsd: spent / 1_000_000, budgetUsd: budget / 1_000_000 };
}

export function parseAttachReply(raw: unknown, apiUrl: string, runId: RunId): CloudAttachReply {
  if (!isRecord(raw) || typeof raw["token"] !== "string" || typeof raw["expires_at"] !== "string") {
    throw new TeleportError("transport_error", "Cloud attach response missed required fields.", {
      remoteUrl: apiUrl,
      runId,
    });
  }
  const rawUrl = typeof raw["attach_url"] === "string" ? raw["attach_url"] : `${apiUrl}/v1/demeter/runs/${runId}/opencode`;
  return {
    attach_url: normalizeCloudApiUrl(rawUrl),
    attach_password: raw["token"],
    expires_at: raw["expires_at"],
  };
}
