import type { Plugin } from "@opencode/plugin/tui";
import {
  formatActiveProgressLine,
  type ActiveTeleportProgress,
  type HandedOffBadgeState,
} from "./tui-slot";

const DEFAULT_SPINNER_TICK_MS = 250;
const DEFAULT_HEARTBEAT_TOAST_MS = 8_000;

export interface ProgressController {
  readonly begin: (op: {
    readonly operation: "push" | "pull" | "offload";
    readonly sessionId?: string;
    readonly stage: string;
    readonly message: string;
    readonly target?: string;
  }) => void;
  readonly update: (patch: {
    readonly stage?: string;
    readonly message?: string;
    readonly runId?: string;
  }) => void;
  readonly onRpcEvent: (data: {
    readonly operation?: string;
    readonly session_id?: string;
    readonly stage?: string;
    readonly message?: string;
    readonly run_id?: string;
  }) => void;
  readonly clear: () => void;
  readonly setSlotsMounted: (mounted: boolean) => void;
  readonly dispose: () => void;
}

export function createProgressController(
  context: Plugin.Context,
  uiState: HandedOffBadgeState,
  updateUiState: (mutation: (draft: HandedOffBadgeState) => void) => void,
  opts?: { readonly tickMs?: number; readonly heartbeatMs?: number },
): ProgressController {
  const tickMs = opts?.tickMs ?? DEFAULT_SPINNER_TICK_MS;
  const heartbeatMs = opts?.heartbeatMs ?? DEFAULT_HEARTBEAT_TOAST_MS;
  let slotsMounted = false;
  let tickTimer: ReturnType<typeof setInterval> | null = null;
  let lastToastAt = 0;
  /** An offload begun here ends when its batch does, not when its first session completes. */
  let batchRunning = false;

  const stopTicker = () => {
    if (tickTimer !== null) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  };

  const ensureTicker = () => {
    if (tickTimer !== null) return;
    tickTimer = setInterval(() => {
      const active = uiState.active;
      if (active === null) {
        stopTicker();
        return;
      }
      updateUiState((draft) => {
        if (draft.active !== null) {
          draft.active = { ...draft.active, tick: draft.active.tick + 1 };
        }
      });
      const now = Date.now();
      if (!slotsMounted && now - lastToastAt >= heartbeatMs && uiState.active !== null) {
        lastToastAt = now;
        context.ui.toast.show({
          title: "Teleport in progress",
          message: formatActiveProgressLine(uiState.active, now),
          variant: "info",
          duration: heartbeatMs + 1000,
        });
      }
    }, tickMs);
    if (typeof (tickTimer as { unref?: () => void }).unref === "function") {
      (tickTimer as { unref: () => void }).unref();
    }
  };

  const begin: ProgressController["begin"] = (op) => {
    const now = Date.now();
    lastToastAt = now;
    batchRunning = op.operation === "offload";
    const next: ActiveTeleportProgress = {
      operation: op.operation,
      ...(op.sessionId !== undefined ? { sessionId: op.sessionId } : {}),
      stage: op.stage,
      message: op.message,
      ...(op.target !== undefined ? { target: op.target } : {}),
      startedAt: now,
      tick: 0,
    };
    updateUiState((draft) => {
      draft.active = next;
    });
    ensureTicker();
    if (!slotsMounted) {
      context.ui.toast.show({
        title: "Teleport",
        message: formatActiveProgressLine(next, now),
        variant: "info",
        duration: heartbeatMs + 1000,
      });
    }
  };

  const update: ProgressController["update"] = (patch) => {
    updateUiState((draft) => {
      if (draft.active === null) return;
      draft.active = {
        ...draft.active,
        ...(patch.stage !== undefined ? { stage: patch.stage } : {}),
        ...(patch.message !== undefined ? { message: patch.message } : {}),
        ...(patch.runId !== undefined ? { runId: patch.runId } : {}),
      };
    });
  };

  const clear = () => {
    batchRunning = false;
    stopTicker();
    updateUiState((draft) => {
      draft.active = null;
    });
  };

  const onRpcEvent: ProgressController["onRpcEvent"] = (data) => {
    const op = data.operation === "pull" ? "pull" : data.operation === "offload" ? "offload" : "push";
    if (data.stage === "completed" && !batchRunning) {
      clear();
    } else if (typeof data.message === "string") {
      const now = Date.now();
      if (uiState.active === null) {
        updateUiState((draft) => {
          draft.active = {
            operation: op,
            ...(typeof data.session_id === "string" ? { sessionId: data.session_id } : {}),
            stage: typeof data.stage === "string" ? data.stage : "working",
            message: data.message!,
            ...(typeof data.run_id === "string" ? { runId: data.run_id } : { target: "" }),
            startedAt: now,
            tick: 0,
          };
        });
        ensureTicker();
      } else {
        update({
          ...(typeof data.stage === "string" ? { stage: data.stage } : {}),
          message: data.message,
          ...(typeof data.run_id === "string" ? { runId: data.run_id } : {}),
        });
      }
    }
    if (typeof data.message !== "string") return;
    const suffix = typeof data.run_id === "string" ? ` (${data.run_id.slice(-6)})` : "";
    lastToastAt = Date.now();
    context.ui.toast.show({
      title: "Teleport",
      message: `${data.message}${suffix}`,
      variant: "info",
      duration: 8000,
    });
  };

  return {
    begin,
    update,
    onRpcEvent,
    clear,
    setSlotsMounted: (mounted) => {
      slotsMounted = mounted;
    },
    dispose: stopTicker,
  };
}
