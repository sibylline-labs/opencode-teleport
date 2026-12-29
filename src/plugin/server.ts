import { hostname } from "node:os";
import { Plugin } from "@opencode/plugin";
import {
  acceptRemoteLease,
  assertLocalCanWrite,
  generateLeaseId,
  isTeleportError,
  parseCommitSha,
  parseSessionId,
  parseTeleportBundle,
  releaseRemoteLease,
  toSafeErrorSummary,
} from "../core/index";
import type { TeleportProgressEvent } from "../engine/index";
import {
  captureWorkspace,
  computeWorkspaceFingerprint,
  inspectRepo,
  materializeWorkspace,
  mutateSessionLease,
  readLeaseStore,
  readSessionLease,
} from "../git/index";
import { DEFAULT_CLOUD_API_URL, normalizeCloudApiUrl } from "../transport/index";
import { parsePluginOptions } from "./commands";
import { TeleportRpc } from "./rpc";
import {
  handleLoginRpc,
  handleOffloadRpc,
  handlePullRpc,
  handlePushRpc,
  handleRexHostsRpc,
  handleSessionsRpc,
  type HandlerRuntime,
} from "./server-handlers";

export function createTeleportPlugin(): Plugin.Plugin {
  return Plugin.define({
    id: "opencode-teleport",
    async setup(ctx) {
      const options = parsePluginOptions(ctx.options);
      const directory = ctx.location.directory;
      const defaultCloudApiUrl = normalizeCloudApiUrl(
        options.defaultCloudUrl ?? process.env["TELEPORT_CLOUD_URL"] ?? DEFAULT_CLOUD_API_URL,
      );

      let emitProgress: (ev: TeleportProgressEvent) => void = () => {};
      let emitLoginPrompt: (prompt: { readonly verification_uri: string; readonly user_code: string }) => void = () => {};
      let emitLeaseBlocked: (ev: {
        readonly session_id: string;
        readonly state: string;
        readonly message: string;
        readonly run_id?: string;
        readonly remote_url?: string;
      }) => Promise<void> = async () => {};

      // 1. Enforce single-writer lease on prompt admission for vacated local sessions
      const enforceGuard = options.enforcePromptLeaseGuard !== false;
      const hookReg = enforceGuard
        ? await ctx.session.hook("prompt", async (event) => {
            let gitDir: string | null = null;
            try {
              gitDir = (await inspectRepo(directory)).gitDir;
            } catch {
              return;
            }
            const lease = readSessionLease(gitDir, event.sessionID);
            try {
              assertLocalCanWrite(lease, event.sessionID);
            } catch (err) {
              // OpenCode's `prompt` hook has no typed rejection API, so a thrown error stops
              // admission via an unhandled defect (HTTP 500). Emit a structured TUI notice first
              // so the user sees the exact lease reason and recovery commands.
              if (isTeleportError(err) && lease !== undefined) {
                await emitLeaseBlocked({
                  session_id: event.sessionID,
                  state: lease.state,
                  message: err.message,
                  ...(lease.remote?.runId !== undefined ? { run_id: lease.remote.runId } : {}),
                  ...(lease.remote !== null ? { remote_url: lease.remote.url } : {}),
                }).catch(() => {});
              }
              throw err;
            }
          })
        : undefined;

      // 2. Register TeleportRpc for BYO HTTP/Tailscale server transport AND native ./tui UX
      const rt: HandlerRuntime = {
        directory,
        options,
        defaultCloudApiUrl,
        onProgress: (ev) => emitProgress(ev),
        onLoginPrompt: (prompt) => emitLoginPrompt(prompt),
      };

      const rpcReg = await ctx.rpc.register(TeleportRpc, {
        receive: async (rawInput, callCtx) => {
          try {
            const input = rawInput as { readonly bundle: unknown; readonly force?: boolean };
            const bundle = parseTeleportBundle(input.bundle);
            const sessionId = bundle.session.info.id;
            const info = await inspectRepo(directory);
            const nowIso = new Date().toISOString();

            const prior = await mutateSessionLease(info.gitDir, sessionId, (cur) => ({
              next: acceptRemoteLease(cur, {
                sessionId,
                leaseId: bundle.lease.lease_id,
                fromHost: bundle.lease.from_host,
                nowIso,
                ...(input.force !== undefined ? { force: input.force } : {}),
              }),
              result: cur,
            }));

            try {
              const materialized = await materializeWorkspace({ cwd: directory, bundle });
              return {
                session_id: sessionId,
                directory: materialized.worktreeRoot,
                head_sha: materialized.headSha,
                lease_id: bundle.lease.lease_id,
              };
            } catch (err) {
              await mutateSessionLease(info.gitDir, sessionId, () => ({ next: prior, result: undefined }));
              throw err;
            }
          } catch (err) {
            const code = isTeleportError(err) ? err.code : "transport_error";
            const msg = isTeleportError(err) ? err.message : "Failed to receive teleport bundle.";
            return callCtx.error("teleport_error", msg, { code });
          }
        },

        export: async (rawInput, callCtx) => {
          try {
            const input = rawInput as {
              readonly session_id: unknown;
              readonly base_sha?: unknown;
              readonly max_untracked_bytes?: unknown;
            };
            const sessionId = parseSessionId(input.session_id);
            const baseSha =
              typeof input.base_sha === "string" ? parseCommitSha(input.base_sha, "base_sha") : undefined;
            const maxUntracked =
              typeof input.max_untracked_bytes === "number" ? input.max_untracked_bytes : undefined;

            const info = await inspectRepo(directory);
            // Taken before the capture: an edit made during it then reads as one the pull may have missed.
            const fingerprint = await computeWorkspaceFingerprint(info.worktreeRoot);
            const captured = await captureWorkspace({
              cwd: info.worktreeRoot,
              ...(baseSha !== undefined ? { baseSha } : {}),
              ...(maxUntracked !== undefined ? { limits: { maxUntrackedTotalBytes: maxUntracked } } : {}),
            });

            const leaseId = generateLeaseId();
            const nowIso = new Date().toISOString();
            await mutateSessionLease(info.gitDir, sessionId, (cur) => ({
              next: releaseRemoteLease(cur, { sessionId, leaseId, fingerprint, nowIso }),
              result: undefined,
            }));

            return {
              repo: captured.repo,
              git_bundle: captured.git_bundle,
              worktree_patch: captured.worktree_patch,
              staged_patch: captured.staged_patch,
              unstaged_patch: captured.unstaged_patch,
              untracked_archive: captured.untracked_archive,
              lease: { lease_id: leaseId, from_host: hostname(), issued_at: nowIso },
            };
          } catch (err) {
            const code = isTeleportError(err) ? err.code : "transport_error";
            const msg = isTeleportError(err) ? err.message : "Failed to export workspace bundle.";
            return callCtx.error("teleport_error", msg, { code });
          }
        },

        status: async (_rawInput, callCtx) => {
          try {
            const info = await inspectRepo(directory);
            const dirtyCount = info.porcelainStatus.split("\n").filter((line) => line.trim().length > 0).length;
            return {
              directory: info.worktreeRoot,
              branch: info.branch,
              head_sha: info.headSha,
              dirty_count: dirtyCount,
              fingerprint: await computeWorkspaceFingerprint(info.worktreeRoot),
              leases: readLeaseStore(info.gitDir),
            };
          } catch (err) {
            const code = isTeleportError(err) ? err.code : "git_error";
            const msg = isTeleportError(err) ? err.message : "Failed to read teleport status.";
            return callCtx.error("teleport_error", msg, { code });
          }
        },

        rex_hosts: async () => handleRexHostsRpc(),
        push: async (rawInput, callCtx) => {
          try {
            return await handlePushRpc(rawInput, rt);
          } catch (err) {
            const safe = toSafeErrorSummary(err);
            return callCtx.error("teleport_error", safe.message, { code: safe.code });
          }
        },
        pull: async (rawInput, callCtx) => {
          try {
            return await handlePullRpc(rawInput, rt);
          } catch (err) {
            const safe = toSafeErrorSummary(err);
            return callCtx.error("teleport_error", safe.message, { code: safe.code });
          }
        },
        sessions: async (rawInput, callCtx) => {
          try {
            return await handleSessionsRpc(rawInput, rt);
          } catch (err) {
            const safe = toSafeErrorSummary(err);
            return callCtx.error("teleport_error", safe.message, { code: safe.code });
          }
        },
        offload: async (rawInput, callCtx) => {
          try {
            return await handleOffloadRpc(rawInput, rt);
          } catch (err) {
            const safe = toSafeErrorSummary(err);
            return callCtx.error("teleport_error", safe.message, { code: safe.code });
          }
        },
        login: async (rawInput, callCtx) => {
          try {
            return await handleLoginRpc(rawInput, rt);
          } catch (err) {
            const safe = toSafeErrorSummary(err);
            return callCtx.error("teleport_error", safe.message, { code: safe.code });
          }
        },
      });

      emitProgress = (ev) => {
        void rpcReg.events.emit("progress", {
          session_id: ev.sessionId,
          operation: ev.operation,
          stage: ev.stage,
          message: ev.message,
          ...(ev.runId !== undefined ? { run_id: ev.runId } : {}),
        });
      };
      emitLoginPrompt = (prompt) => {
        void rpcReg.events.emit("login_prompt", prompt);
      };
      emitLeaseBlocked = async (ev) => {
        await rpcReg.events.emit("lease_blocked", ev);
      };

      return async () => {
        await rpcReg.dispose();
        if (hookReg !== undefined) await hookReg.dispose();
      };
    },
  });
}

export default createTeleportPlugin();
