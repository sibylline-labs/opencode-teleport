export interface TeleportErrorMeta {
  readonly exitCode: number;
  readonly summary: string;
}

export const TELEPORT_ERROR_CATALOG = {
  invalid_arguments: { exitCode: 2, summary: "Invalid CLI arguments" },
  config_missing: { exitCode: 2, summary: "Required configuration missing" },
  invalid_bundle: { exitCode: 3, summary: "Invalid teleport-bundle@1 payload" },
  secret_detected: { exitCode: 4, summary: "Secret detected; transfer refused" },
  binary_file_refused: { exitCode: 4, summary: "Binary untracked file refused" },
  size_limit_exceeded: { exitCode: 4, summary: "Bundle size limit exceeded" },
  unsafe_archive_entry: { exitCode: 4, summary: "Unsafe archive entry refused" },
  lease_conflict: { exitCode: 5, summary: "Session lease already handed off" },
  lease_in_flight: { exitCode: 5, summary: "Session handoff already in flight" },
  lease_handed_off: { exitCode: 5, summary: "Session is vacated; active writer is remote" },
  lease_not_handed_off: { exitCode: 5, summary: "Session lease is not handed off" },
  workspace_diverged: { exitCode: 5, summary: "Local workspace diverged since handoff" },
  git_error: { exitCode: 6, summary: "Git operation failed" },
  patch_apply_failed: { exitCode: 6, summary: "Patch apply failed; target rolled back" },
  opencode_server_error: { exitCode: 7, summary: "OpenCode server request failed" },
  session_not_found: { exitCode: 7, summary: "OpenCode session not found" },
  transport_error: { exitCode: 8, summary: "Remote transport failed" },
  auth_origin_mismatch: { exitCode: 8, summary: "Credential origin mismatch" },
  auth_required: { exitCode: 2, summary: "Cloud authentication required" },
  auth_failed: { exitCode: 8, summary: "Cloud authorization failed" },
  entitlement_required: { exitCode: 4, summary: "Cloud entitlement required or lapsed" },
  interrupted: { exitCode: 130, summary: "Interrupted by SIGINT" },
  terminated: { exitCode: 143, summary: "Terminated by SIGTERM" },
  cloud_run_failed: { exitCode: 8, summary: "Cloud teleport run or export failed" },
} as const satisfies Record<string, TeleportErrorMeta>;

export type TeleportErrorCode = keyof typeof TELEPORT_ERROR_CATALOG;

export function isTeleportErrorCode(value: unknown): value is TeleportErrorCode {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(TELEPORT_ERROR_CATALOG, value);
}
