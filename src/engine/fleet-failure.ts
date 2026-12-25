import { isTeleportError, TeleportError, toSafeErrorSummary, type SessionId } from "../core/index";

export interface FleetFailure {
  readonly sessionId: SessionId;
  readonly code: string;
  readonly message: string;
}

export interface MemberError {
  readonly sessionId: SessionId;
  readonly error: unknown;
}

export function toFleetFailure({ sessionId, error }: MemberError): FleetFailure {
  const { code, message } = toSafeErrorSummary(error);
  return { sessionId, code, message };
}

/** The error for a lift that moved nothing: it names every member that stood in the way, not only the first. */
export function nothingLifted(errors: readonly MemberError[], total: number): unknown {
  const first = errors.map((e) => e.error).find(isTeleportError);
  if (first === undefined) return errors[0]?.error;
  const secrets = errors.flatMap(({ error }) => (isTeleportError(error) ? (error.details?.rejected?.secrets ?? []) : []));
  const lines = errors.map(toFleetFailure).map((f) => `  x ${f.sessionId} [${f.code}]: ${f.message}`);
  return new TeleportError(
    first.code,
    [
      `Nothing was lifted: ${errors.length} of ${total} session(s) could not be teleported.`,
      ...lines,
      ...(errors.length < total ? ["Fix them, or leave them on this machine with --exclude <ses_id>."] : []),
    ].join("\n"),
    secrets.length > 0 ? { rejected: { secrets } } : undefined,
  );
}
