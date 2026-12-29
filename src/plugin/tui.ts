import type { Plugin } from "@opencode/plugin/tui";
import type { LeaseStoreDocument } from "../core/index";
import { TeleportRpc } from "./rpc";
import { resolveActiveSession, type SessionsSnapshot, type TuiTeleportCallbacks } from "./tui-actions";
import { dispatchTuiTeleport } from "./tui-menu";
import { rexHostOf } from "./tui-handoff";
import { createProgressController } from "./tui-progress";
import { createPullReopenTracker } from "./tui-reopen";
import { createRexDirectories } from "./tui-rex";
import { mountTeleportSlots, type HandedOffBadgeState } from "./tui-slot";

/** Literal imports in this file: OpenCode supplies its own UI packages here and in no other file of the plugin. */
async function loadUi(): Promise<{ readonly ui: unknown; readonly solid: unknown }> {
  // @ts-ignore -- supplied by OpenCode, not a dependency of this package
  const [ui, solid] = await Promise.all([import("@opentui/solid"), import("solid-js")]);
  return { ui, solid };
}

export function createTeleportTuiPlugin(): Plugin.Definition {
  return {
    id: "opencode-teleport.tui",
    async setup(context) {
      const [uiState, updateUiState] = context.storage.memory<HandedOffBadgeState>("leases", {
        initial: { sessions: {}, active: null },
      });

      const syncLeases = (leases: LeaseStoreDocument) => {
        updateUiState((draft) => {
          const next: Record<string, { readonly label: string; readonly runId?: string }> = {};
          for (const [sid, rec] of Object.entries(leases.sessions)) {
            if (rec.state === "handed_off") {
              const runTag = rec.remote?.runId !== undefined ? ` · ${rec.remote.runId.slice(-6)}` : "";
              next[sid] = {
                label: rexHostOf(rec.remote?.url) ?? `cloud${runTag}`,
                ...(rec.remote?.runId !== undefined ? { runId: rec.remote.runId } : {}),
              };
            }
          }
          draft.sessions = next;
        });
      };

      const reopenTracker = createPullReopenTracker(context);
      reopenTracker.snapshotOpenTabs();
      const progress = createProgressController(context, uiState, updateUiState);
      const rpc = context.client.rpc(TeleportRpc);

      const stopDeleted = context.data.on?.("session.deleted", (event) => {
        const sid = (event as { readonly data?: { readonly sessionID?: string } }).data?.sessionID;
        if (typeof sid === "string") reopenTracker.onSessionDeleted(sid);
      });

      const stopCreated = context.data.on?.("session.created", (event) => {
        const sid = (event as { readonly data?: { readonly sessionID?: string } }).data?.sessionID;
        if (typeof sid === "string") reopenTracker.onSessionCreated(sid);
      });

      const stopProgress = rpc.events.on("progress", (event) => {
        const data = event.data as {
          readonly session_id?: string;
          readonly operation?: string;
          readonly stage?: string;
          readonly message?: string;
          readonly run_id?: string;
        };
        if (data?.operation === "pull" && typeof data.session_id === "string") {
          if (data.stage === "completed") {
            void reopenTracker.restoreSession(data.session_id);
          } else {
            reopenTracker.markPullProgress(data.session_id);
          }
        }
        if (data !== undefined) progress.onRpcEvent(data);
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
          readonly remote_url?: string;
        };
        const rexHost = rexHostOf(data?.remote_url);
        if (typeof data?.session_id === "string" && data.state === "handed_off") {
          const sid = data.session_id;
          const runTag = typeof data.run_id === "string" ? ` · ${data.run_id.slice(-6)}` : "";
          updateUiState((draft) => {
            draft.sessions[sid] = {
              label: rexHost ?? `cloud${runTag}`,
              ...(typeof data.run_id === "string" ? { runId: data.run_id } : {}),
            };
          });
        }
        if (typeof data?.message !== "string") return;
        context.ui.toast.show({
          title: data.state === "handed_off" ? `Session is ${rexHost !== null ? `on ${rexHost}` : "in Cloud"}` : "Session lease locked",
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

      const cb: TuiTeleportCallbacks = {
        syncLeases,
        beginProgress: progress.begin,
        updateProgress: progress.update,
        clearProgress: progress.clear,
        markPullStarting: reopenTracker.markPullStarting,
        restorePulledSession: reopenTracker.restoreSession,
        rexDirectories: createRexDirectories(context),
      };
      context.keymap.layer(() => ({
        mode: "global",
        priority: 10,
        commands: [
          {
            id: "teleport.slash",
            title: "Teleport Session",
            description: "Teleport session & workspace to/from Cloud, a Rex host or remote OpenCode (cloud|<rex-host>|local|pull|attach|offload|status|login)",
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
            description: "Batch-offload running local sessions to Sibylline Cloud (or a Rex host with /teleport offload --to)",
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

      const slots = await mountTeleportSlots(context, {
        state: uiState,
        loadUi,
        onTabsObserved: reopenTracker.snapshotOpenTabs,
      });
      progress.setSlotsMounted(slots.mounted);

      return () => {
        progress.dispose();
        stopDeleted?.();
        stopCreated?.();
        stopProgress();
        stopLoginPrompt();
        stopLeaseBlocked();
        slots.stop();
      };
    },
  };
}

export default createTeleportTuiPlugin();
