import type { Plugin } from "@opencode/plugin/tui";
import type { LeaseStoreDocument } from "../core/index";
import { TeleportRpc } from "./rpc";
import { resolveActiveSession, resyncSessionAfterPull, type SessionsSnapshot } from "./tui-actions";
import { dispatchTuiTeleport } from "./tui-menu";
import { mountTeleportStatusSlot, type HandedOffBadgeState } from "./tui-slot";

export function createTeleportTuiPlugin(): Plugin.Definition {
  return {
    id: "opencode-teleport.tui",
    async setup(context) {
      const [badgeState, updateBadgeState] = context.storage.memory<HandedOffBadgeState>("leases", {
        initial: { sessions: {} },
      });

      const syncLeases = (leases: LeaseStoreDocument) => {
        updateBadgeState((draft) => {
          const next: Record<string, { readonly label: string; readonly runId?: string }> = {};
          for (const [sid, rec] of Object.entries(leases.sessions)) {
            if (rec.state === "handed_off") {
              const runTag = rec.remote?.runId !== undefined ? ` · ${rec.remote.runId.slice(-6)}` : "";
              next[sid] = {
                label: `cloud${runTag}`,
                ...(rec.remote?.runId !== undefined ? { runId: rec.remote.runId } : {}),
              };
            }
          }
          draft.sessions = next;
        });
      };

      const rpc = context.client.rpc(TeleportRpc);
      const recentlyDeleted = new Map<string, number>();
      const REIMPORT_WINDOW_MS = 60_000;

      const stopDeleted = context.data.on?.("session.deleted", (event) => {
        const sid = (event as { readonly data?: { readonly sessionID?: string } }).data?.sessionID;
        if (typeof sid === "string") recentlyDeleted.set(sid, Date.now());
      });

      const stopCreated = context.data.on?.("session.created", (event) => {
        const sid = (event as { readonly data?: { readonly sessionID?: string } }).data?.sessionID;
        if (typeof sid !== "string") return;
        const deletedAt = recentlyDeleted.get(sid);
        if (deletedAt === undefined) return;
        recentlyDeleted.delete(sid);
        if (Date.now() - deletedAt > REIMPORT_WINDOW_MS) return;
        // Run after OpenCode's built-in `session.created` handler finishes marking `session.message:<id>` complete.
        queueMicrotask(() => {
          void resyncSessionAfterPull(context, sid);
        });
      });

      const stopProgress = rpc.events.on("progress", (event) => {
        const data = event.data as {
          readonly session_id?: string;
          readonly operation?: string;
          readonly stage?: string;
          readonly message?: string;
          readonly run_id?: string;
        };
        if (data?.operation === "pull" && data.stage === "completed" && typeof data.session_id === "string") {
          void resyncSessionAfterPull(context, data.session_id);
        }
        if (typeof data?.message !== "string") return;
        const suffix = typeof data.run_id === "string" ? ` (${data.run_id.slice(-6)})` : "";
        context.ui.toast.show({
          title: "Teleport",
          message: `${data.message}${suffix}`,
          variant: "info",
          duration: 5000,
        });
      });

      const stopLoginPrompt = rpc.events.on("login_prompt", (event) => {
        const data = event.data as { readonly verification_uri?: string; readonly user_code?: string };
        if (typeof data?.user_code !== "string") return;
        context.ui.toast.show({
          title: `Sign-in code: ${data.user_code}`,
          message: typeof data.verification_uri === "string" ? data.verification_uri : "Complete sign-in in your browser.",
          variant: "info",
          duration: 15_000,
        });
      });

      const stopLeaseBlocked = rpc.events.on("lease_blocked", (event) => {
        const data = event.data as {
          readonly session_id?: string;
          readonly state?: string;
          readonly message?: string;
          readonly run_id?: string;
        };
        if (typeof data?.session_id === "string" && data.state === "handed_off") {
          const sid = data.session_id;
          const runTag = typeof data.run_id === "string" ? ` · ${data.run_id.slice(-6)}` : "";
          updateBadgeState((draft) => {
            draft.sessions[sid] = {
              label: `cloud${runTag}`,
              ...(typeof data.run_id === "string" ? { runId: data.run_id } : {}),
            };
          });
        }
        if (typeof data?.message !== "string") return;
        context.ui.toast.show({
          title: data.state === "handed_off" ? "Session is in Cloud" : "Session lease locked",
          message: data.message,
          variant: "warning",
          duration: 10_000,
        });
      });

      // Hydrate initial handed-off badges asynchronously without blocking TUI startup
      void (async () => {
        try {
          const { sessionId, location } = resolveActiveSession(context);
          const snap = (await rpc.sessions(
            sessionId !== undefined ? { current_session_id: sessionId } : {},
            location !== undefined ? { location } : undefined,
          )) as SessionsSnapshot;
          syncLeases(snap.leases);
        } catch {
          // Non-git directory or server still warming up
        }
      })();

      const cb = { syncLeases };
      context.keymap.layer(() => ({
        mode: "global",
        priority: 10,
        commands: [
          {
            id: "teleport.slash",
            title: "Teleport Session",
            description: "Teleport session & workspace to/from Cloud or remote OpenCode (cloud|local|pull|attach|offload|status|login)",
            group: "Teleport",
            palette: true,
            suggested: true,
            slash: { name: "teleport", arguments: true },
            run: async (input) => {
              await dispatchTuiTeleport(context, input, cb);
            },
          },
          {
            id: "teleport.cloud",
            title: "Teleport: Push to Cloud",
            description: "Push active session and workspace to Sibylline Cloud",
            group: "Teleport",
            palette: true,
            run: async () => {
              await dispatchTuiTeleport(context, "cloud", cb);
            },
          },
          {
            id: "teleport.cloud.clean",
            title: "Teleport: Push Clean (Transcript Only)",
            description: "Push active session onto clean origin branch (skips dirty local files)",
            group: "Teleport",
            palette: true,
            run: async () => {
              await dispatchTuiTeleport(context, "cloud --clean", cb);
            },
          },
          {
            id: "teleport.offload",
            title: "Teleport: Offload Active Sessions",
            description: "Batch-offload running local sessions to Sibylline Cloud",
            group: "Teleport",
            palette: true,
            run: async () => {
              await dispatchTuiTeleport(context, "offload", cb);
            },
          },
          {
            id: "teleport.pull",
            title: "Teleport: Pull Back Locally",
            description: "Pull handed-off session and workspace back to this machine",
            group: "Teleport",
            palette: true,
            run: async () => {
              await dispatchTuiTeleport(context, "pull", cb);
            },
          },
          {
            id: "teleport.attach",
            title: "Teleport: Attach to Cloud Run",
            description: "Attach to this session's active Cloud or remote run",
            group: "Teleport",
            palette: true,
            run: async () => {
              await dispatchTuiTeleport(context, "attach", cb);
            },
          },
        ],
      }));

      const stopSlot = await mountTeleportStatusSlot(context, (sessionID) => {
        if (sessionID === undefined) return null;
        const entry = badgeState.sessions[sessionID];
        return entry !== undefined ? `[${entry.label}]` : null;
      });

      return () => {
        stopDeleted?.();
        stopCreated?.();
        stopProgress();
        stopLoginPrompt();
        stopLeaseBlocked();
        stopSlot();
      };
    },
  };
}

export default createTeleportTuiPlugin();
