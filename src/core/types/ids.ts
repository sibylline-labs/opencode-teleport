import { randomUUID } from "node:crypto";
import { TeleportError } from "../errors/teleport-error";

declare const SESSION_ID_BRAND: unique symbol;
declare const LEASE_ID_BRAND: unique symbol;
declare const COMMIT_SHA_BRAND: unique symbol;
declare const RUN_ID_BRAND: unique symbol;

export type SessionId = string & { readonly [SESSION_ID_BRAND]: "SessionId" };
export type LeaseId = string & { readonly [LEASE_ID_BRAND]: "LeaseId" };
export type CommitSha = string & { readonly [COMMIT_SHA_BRAND]: "CommitSha" };
export type RunId = string & { readonly [RUN_ID_BRAND]: "RunId" };

const SESSION_ID_RE = /^ses_[A-Za-z0-9_-]{8,128}$/;
const LEASE_ID_RE = /^tpt_[A-Za-z0-9_-]{8,128}$/;
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/;
const RUN_ID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

export function isRunId(value: string): boolean {
  return RUN_ID_RE.test(value);
}

export function parseRunId(value: unknown, field = "run_id"): RunId {
  if (typeof value !== "string" || !RUN_ID_RE.test(value)) {
    throw new TeleportError("invalid_arguments", `Invalid ${field}: expected 26-character Crockford ULID.`);
  }
  return value as RunId;
}

export function parseSessionId(value: unknown, field = "session_id"): SessionId {
  if (typeof value !== "string" || !SESSION_ID_RE.test(value)) {
    throw new TeleportError("invalid_arguments", `Invalid ${field}: expected ses_<id> format.`);
  }
  return value as SessionId;
}

export function parseLeaseId(value: unknown, field = "lease_id"): LeaseId {
  if (typeof value !== "string" || !LEASE_ID_RE.test(value)) {
    throw new TeleportError("invalid_bundle", `Invalid ${field}: expected tpt_<id> format.`);
  }
  return value as LeaseId;
}

export function parseCommitSha(value: unknown, field = "commit_sha"): CommitSha {
  if (typeof value !== "string" || !COMMIT_SHA_RE.test(value)) {
    throw new TeleportError("invalid_bundle", `Invalid ${field}: expected 40-char lowercase hex SHA.`);
  }
  return value as CommitSha;
}

export function generateLeaseId(): LeaseId {
  return `tpt_${randomUUID().replaceAll("-", "")}` as LeaseId;
}

export function generateOpToken(): string {
  return `op_${randomUUID().replaceAll("-", "")}`;
}
