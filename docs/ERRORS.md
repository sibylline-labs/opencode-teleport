# Error Catalog

Every failure in `@sibylline-labs/opencode-teleport` carries a stable error code from `TELEPORT_ERROR_CATALOG` (`src/core/errors/catalog.ts`), maps to a non-zero CLI exit code, and never includes raw secret values.

## `invalid_arguments`
- **Exit code**: `2`
- **Cause**: Missing required CLI flag, unknown subcommand, or invalid flag value.
- **Fix**: Run `teleport --help` and supply the required `--session`, `--remote`, or `--remote-dir` options.

## `config_missing`
- **Exit code**: `2`
- **Cause**: Required remote server URL, server URL, or directory was not provided via flags, environment, or config.
- **Fix**: Pass `--remote <url>` / `--server <url>` / `--remote-dir <path>` or set `TELEPORT_REMOTE_URL`, `OPENCODE_SERVER_URL`, and `TELEPORT_REMOTE_DIR`.

## `invalid_bundle`
- **Exit code**: `3`
- **Cause**: Bundle JSON failed schema validation, carries an unsupported `version`, or violates cross-field invariants.
- **Fix**: Ensure both endpoints run a compatible `teleport-bundle@1` version and re-export the bundle.

## `secret_detected`
- **Exit code**: `4`
- **Cause**: Fail-closed secret scanner flagged an untracked file, a changed tracked file, an unpushed commit (its paths, content, or metadata such as the message and author), the `branch name`, or the `origin URL`, e.g., `.env`, `.secret.env`, `.dev-credentials`, private keys, provider tokens, or high-entropy secrets. The rule `unscannable-content` means a change could not be read as text, usually because a merge conflict is unresolved.
- **Fix**: Remove or `.gitignore` the flagged file(s) listed in `rejected.secrets` and retry. When the reason names an unpushed commit, a new commit that deletes the secret is not enough, because the old version is still sent: rewrite that commit (`git rebase -i` or `git commit --amend`) and rotate the secret if it was shared. If the commit is already on a remote, run `git fetch` so your clone knows. A repo with no remote has its whole history scanned. For the `branch name`, rename it with `git branch -m`; for the `origin URL`, take the token out with `git remote set-url origin <url>` and use a credential helper. Secret values are intentionally omitted from output, and a file name that holds one is shown as `[redacted]`.

## `binary_file_refused`
- **Exit code**: `4`
- **Cause**: An untracked non-ignored file contains NUL bytes (binary content) and cannot be bundled.
- **Fix**: Add the binary artifact to `.gitignore` or commit it via git if intended to be tracked, then retry.

## `size_limit_exceeded`
- **Exit code**: `4`
- **Cause**: The git bundle (> 25 MiB), worktree patch (> 10 MiB), untracked file (> 5 MiB), or total untracked archive (> 10 MiB) exceeded its size limit.
- **Fix**: Push commits to your git remote first, clean/ignore large untracked files, or raise `--max-untracked-bytes` where appropriate.

## `unsafe_archive_entry`
- **Exit code**: `4`
- **Cause**: An incoming `untracked_archive` contained an absolute path, `..` traversal segment, symlink, special file, or exceeded the uncompressed byte cap.
- **Fix**: Reject the untrusted archive and regenerate the bundle from a clean workspace.

## `lease_conflict`
- **Exit code**: `5`
- **Cause**: Attempted to push a session whose local lease is already `handed_off` to a remote host, or to a directory on a Rex host where another teleported session is working.
- **Fix**: Run `teleport pull` to reclaim the session the message names first, or pass `--force` if you intentionally want to supersede the remote copy.

## `lease_in_flight`
- **Exit code**: `5`
- **Cause**: Another teleport operation currently holds an active `handing_off` lock for this session.
- **Fix**: Wait for the in-flight operation to finish, or pass `--force` if a prior process terminated unexpectedly.

## `lease_handed_off`
- **Exit code**: `5`
- **Cause**: Attempted to send a prompt or write to a locally vacated session whose active writer lease is held remotely.
- **Fix**: Continue in the remote session (`teleport attach`) or run `teleport pull` to reclaim local ownership.

## `lease_not_handed_off`
- **Exit code**: `5`
- **Cause**: Attempted to pull into a session whose local lease is `local_active` (not handed off).
- **Fix**: Push the session first, or pass `--force` to overwrite the local workspace and session intentionally.

## `workspace_diverged`
- **Exit code**: `5`
- **Cause**: Local working tree changed after the session was handed off, so pulling would overwrite unrecorded local edits. For a push to a Rex host: the directory there has uncommitted changes that the push would delete and that your last pull did not restore on this machine.
- **Fix**: Commit, stash, or discard the edits first, or pass `--force` to replace them. On a push, do that on the Rex host.

## `git_error`
- **Exit code**: `6`
- **Cause**: A git command failed (not a git repository, missing `base_sha`, or unbundle/fetch failure).
- **Fix**: Verify the directory is a valid git repository sharing commit history with the target (`base_sha` present).

## `patch_apply_failed`
- **Exit code**: `6`
- **Cause**: Applying `worktree_patch` / staged or unstaged patches failed cleanly; the worktree was rolled back to its pre-operation state.
- **Fix**: Reconcile branch/commit state between local and remote repositories and retry.

## `opencode_server_error`
- **Exit code**: `7`
- **Cause**: HTTP request or CLI call to an `opencode serve` instance failed (unreachable, unauthorized, or unexpected response).
- **Fix**: Verify the server URL, `OPENCODE_SERVER_PASSWORD` / `OPENCODE_PASSWORD` / `--password`, and server health via `GET /api/info`.

## `session_not_found`
- **Exit code**: `7`
- **Cause**: The specified `ses_...` session ID does not exist on the target `opencode serve` instance.
- **Fix**: Check active session IDs with `opencode session list --server <url>` and pass an explicit `--session <ses_id>`.

## `transport_error`
- **Exit code**: `8`
- **Cause**: Remote transport (`byo-rpc`, `byo-rex`, `byo-ssh`, or `byo-local`) failed to reach or execute on the remote host.
- **Fix**: Verify remote URL/SSH connectivity, that `--remote-dir` exists, and (for `rpc`) that `@sibylline-labs/opencode-teleport` is loaded on the remote `opencode serve`. For `rex`, run `rex hosts check <label>` and check that `opencode serve --service` is running on that host.

## `auth_origin_mismatch`
- **Exit code**: `8`
- **Cause**: Attempted to send credentials bound to one server origin to a different origin.
- **Fix**: Configure separate credentials per server origin (`--password` for local, `--remote-password` for remote, or sign in per cloud URL with `teleport login --url <url>`).

## `auth_required`
- **Exit code**: `2`
- **Cause**: No valid Sibylline Cloud credential is configured for the target API host, the saved credential has expired or has unsafe file permissions, or the server returned `401 invalid_token`.
- **Fix**: Run `teleport login` (or set `TELEPORT_CLOUD_TOKEN` for the matching host), or fix permissions with `chmod 600 ~/.config/opencode-teleport/credentials.json`.

## `auth_failed`
- **Exit code**: `8`
- **Cause**: Device login was denied or expired, or the cloud API rejected authorization (`403 human_required`, `403 feature_disabled`, or `403 not_run_owner`).
- **Fix**: Re-run `teleport login` with a human member account (service tokens cannot teleport sessions) that owns the target run or holds admin access.

## `entitlement_required`
- **Exit code**: `4`
- **Cause**: The organization's cloud entitlement has lapsed or is not active (`402 entitlement_lapsed`).
- **Fix**: Restore billing or enable Demeter in the Sibylline portal before pushing new cloud sessions. Existing runs can still be exported via `teleport pull <run_id>`.

## `cloud_run_failed`
- **Exit code**: `8`
- **Cause**: A cloud teleport run failed, was cancelled, timed out while waiting for readiness, could not be found (`404 run_not_found`), was no longer active (`409 run_not_active`), or failed workspace capture (`409 export_failed`).
- **Fix**: Inspect the run status in the Sibylline portal; on `export_failed`, the cloud run remains active and you can retry `teleport pull <run_id>`.

## `interrupted`
- **Exit code**: `130`
- **Cause**: Ctrl-C (SIGINT) while a Rex tunnel was open. The tunnel was closed and the local lease went back to what it was before the command.
- **Fix**: Run the command again. If a push reports `lease_conflict`, the remote had already accepted the session: pass `--force`.

## `terminated`
- **Exit code**: `143`
- **Cause**: SIGTERM, or SIGHUP from a closed terminal, while a Rex tunnel was open. The tunnel was closed and the local lease went back to what it was before the command.
- **Fix**: As for `interrupted`.
