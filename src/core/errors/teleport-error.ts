import { TELEPORT_ERROR_CATALOG, type TeleportErrorCode } from "./catalog";

export interface RejectedSecretItem {
  readonly path: string;
  readonly ruleId: string;
  readonly reason: string;
  readonly line?: number;
}

export interface RejectedFileItem {
  readonly path: string;
  readonly reason: string;
  readonly bytes?: number;
}

export interface TeleportRejectedReport {
  readonly secrets?: readonly RejectedSecretItem[];
  readonly binaries?: readonly RejectedFileItem[];
  readonly oversized?: readonly RejectedFileItem[];
  readonly unsafeEntries?: readonly RejectedFileItem[];
}

export interface TeleportErrorDetails {
  readonly sessionId?: string;
  readonly leaseId?: string;
  readonly runId?: string;
  readonly remoteUrl?: string;
  readonly statusCode?: number;
  readonly path?: string;
  readonly reason?: string;
  readonly bytes?: number;
  readonly limitBytes?: number;
  readonly rejected?: TeleportRejectedReport;
}

export class TeleportError extends Error {
  readonly code: TeleportErrorCode;
  readonly exitCode: number;
  readonly details: TeleportErrorDetails | undefined;

  constructor(code: TeleportErrorCode, message: string, details?: TeleportErrorDetails) {
    super(message);
    this.name = "TeleportError";
    this.code = code;
    this.exitCode = TELEPORT_ERROR_CATALOG[code].exitCode;
    this.details = details;
  }

  toJSON(): {
    readonly name: string;
    readonly code: TeleportErrorCode;
    readonly exitCode: number;
    readonly message: string;
    readonly details?: TeleportErrorDetails;
  } {
    return this.details === undefined
      ? { name: this.name, code: this.code, exitCode: this.exitCode, message: this.message }
      : {
          name: this.name,
          code: this.code,
          exitCode: this.exitCode,
          message: this.message,
          details: this.details,
        };
  }
}

export function isTeleportError(value: unknown): value is TeleportError {
  return value instanceof TeleportError;
}

export function toSafeErrorSummary(error: unknown): {
  readonly name: string;
  readonly code: TeleportErrorCode | "unexpected_error";
  readonly message: string;
  readonly details?: TeleportErrorDetails;
} {
  if (isTeleportError(error)) {
    return error.details === undefined
      ? { name: error.name, code: error.code, message: error.message }
      : { name: error.name, code: error.code, message: error.message, details: error.details };
  }
  const name = error instanceof Error ? error.name : "Error";
  return {
    name,
    code: "unexpected_error",
    message: "An unexpected internal error occurred.",
  };
}
