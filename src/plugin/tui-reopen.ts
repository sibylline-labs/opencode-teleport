import type { Plugin } from "@opencode/plugin/tui";

export interface SavedTabPosition {
  readonly wasOpen: boolean;
  readonly wasActive: boolean;
  readonly tabIndex: number;
  readonly capturedAt: number;
}

const REIMPORT_WINDOW_MS = 60_000;
const RESTORE_DEDUP_MS = 400;

/**
 * Forces OpenCode's TUI store to re-fetch session metadata and messages after a replace-import.
 * OpenCode's `session.created` handler marks `session.message:<id>` complete (assuming a brand-new
 * empty session), so calling `.sync()` without `.invalidate()` first is a no-op and leaves the
 * viewport blank until the TUI restarts.
 */
export async function resyncSessionAfterPull(context: Plugin.Context, sessionId: string): Promise<void> {
  context.data.session.invalidate?.(sessionId);
  context.data.session.message.invalidate?.(sessionId);
  await Promise.all([
    context.data.session.sync(sessionId).catch(() => {}),
    context.data.session.message.sync(sessionId).catch(() => {}),
  ]);
}

function readCurrentTabPosition(context: Plugin.Context, sessionId: string, now: number): SavedTabPosition | null {
  const route = context.ui.router.current();
  const isRouteActive = route.type === "session" && route.sessionID === sessionId;
  if (context.ui.tabs.enabled()) {
    const tabs = context.ui.tabs.list();
    const idx = tabs.findIndex((t) => t.sessionID === sessionId);
    if (idx >= 0) {
      return {
        wasOpen: true,
        wasActive: tabs[idx]!.active || isRouteActive,
        tabIndex: idx,
        capturedAt: now,
      };
    }
  }
  if (isRouteActive) {
    return { wasOpen: true, wasActive: true, tabIndex: -1, capturedAt: now };
  }
  return null;
}

function reopenTabAndNavigate(
  context: Plugin.Context,
  sessionId: string,
  saved: SavedTabPosition | null,
  forceFocus: boolean,
): void {
  const shouldFocus = forceFocus || saved?.wasActive === true;
  const shouldOpen = shouldFocus || saved?.wasOpen === true;
  if (!shouldOpen) return;

  if (context.ui.tabs.enabled()) {
    if (shouldFocus) {
      context.ui.tabs.focus?.(sessionId);
    } else {
      context.ui.tabs.open?.(sessionId);
    }
    if (saved !== null && saved.tabIndex >= 0) {
      const currentLen = context.ui.tabs.list().length;
      const targetIdx = currentLen > 0 ? Math.min(saved.tabIndex, currentLen - 1) : saved.tabIndex;
      context.ui.tabs.move?.(sessionId, targetIdx);
    }
  }

  if (shouldFocus) {
    context.ui.router.navigate?.({ type: "session", sessionID: sessionId });
  }
}

export interface PullReopenTracker {
  /** Snapshots every currently open tab + active route so pre-delete positions survive listener order. */
  readonly snapshotOpenTabs: () => void;
  /** Records pre-pull tab state right before `rpc.pull` starts (works from a session tab or Home). */
  readonly markPullStarting: (sessionId?: string) => void;
  /** Records pre-delete tab state when a `pull` RPC progress event names a session (incl. external CLI pulls). */
  readonly markPullProgress: (sessionId: string) => void;
  /** Records a `session.deleted` event for replace-import detection. */
  readonly onSessionDeleted: (sessionId: string) => void;
  /** Handles `session.created`: if recently deleted, resyncs messages and auto-reopens the closed tab. */
  readonly onSessionCreated: (sessionId: string) => void;
  /** Resyncs messages and auto-reopens/focuses the pulled session tab (idempotent). */
  readonly restoreSession: (sessionId: string, opts?: { readonly focus?: boolean }) => Promise<void>;
}

export function createPullReopenTracker(context: Plugin.Context): PullReopenTracker {
  const lastKnownTabs = new Map<string, SavedTabPosition>();
  const pendingReopen = new Map<string, SavedTabPosition>();
  const recentlyDeleted = new Map<string, number>();
  const lastRestoredAt = new Map<string, number>();
  let focusNextPulled = false;

  const snapshotOpenTabs = () => {
    const now = Date.now();
    const route = context.ui.router.current();
    if (context.ui.tabs.enabled()) {
      const tabs = context.ui.tabs.list();
      for (let i = 0; i < tabs.length; i++) {
        const tab = tabs[i]!;
        lastKnownTabs.set(tab.sessionID, {
          wasOpen: true,
          wasActive: tab.active || (route.type === "session" && route.sessionID === tab.sessionID),
          tabIndex: i,
          capturedAt: now,
        });
      }
    } else if (route.type === "session") {
      lastKnownTabs.set(route.sessionID, {
        wasOpen: true,
        wasActive: true,
        tabIndex: -1,
        capturedAt: now,
      });
    }
  };

  const captureForSession = (sessionId: string, forceActive = false) => {
    const now = Date.now();
    const current = readCurrentTabPosition(context, sessionId, now);
    const known = lastKnownTabs.get(sessionId);
    const existing = pendingReopen.get(sessionId);
    const base = current ?? existing ?? known;
    if (base !== undefined && base !== null) {
      pendingReopen.set(sessionId, {
        ...base,
        wasActive: forceActive || base.wasActive,
        capturedAt: now,
      });
    } else if (forceActive) {
      pendingReopen.set(sessionId, {
        wasOpen: true,
        wasActive: true,
        tabIndex: -1,
        capturedAt: now,
      });
    }
  };

  const restoreSession = async (sessionId: string, opts?: { readonly focus?: boolean }): Promise<void> => {
    const now = Date.now();
    const prevRestore = lastRestoredAt.get(sessionId);
    const forceFocus = opts?.focus === true || focusNextPulled;
    const saved = pendingReopen.get(sessionId) ?? lastKnownTabs.get(sessionId) ?? null;

    if (prevRestore !== undefined && now - prevRestore < RESTORE_DEDUP_MS) {
      if (forceFocus || saved !== null) {
        reopenTabAndNavigate(context, sessionId, saved, forceFocus);
      }
      pendingReopen.delete(sessionId);
      focusNextPulled = false;
      return;
    }

    lastRestoredAt.set(sessionId, now);
    await resyncSessionAfterPull(context, sessionId);
    reopenTabAndNavigate(context, sessionId, saved, forceFocus);
    pendingReopen.delete(sessionId);
    focusNextPulled = false;
    snapshotOpenTabs();
  };

  return {
    snapshotOpenTabs,
    markPullStarting: (sessionId?: string) => {
      snapshotOpenTabs();
      if (sessionId !== undefined) {
        captureForSession(sessionId, true);
      } else {
        focusNextPulled = true;
      }
    },
    markPullProgress: (sessionId: string) => {
      snapshotOpenTabs();
      captureForSession(sessionId, false);
    },
    onSessionDeleted: (sessionId: string) => {
      const now = Date.now();
      recentlyDeleted.set(sessionId, now);
      if (!pendingReopen.has(sessionId)) {
        captureForSession(sessionId, false);
      }
    },
    onSessionCreated: (sessionId: string) => {
      const deletedAt = recentlyDeleted.get(sessionId);
      if (deletedAt === undefined) return;
      recentlyDeleted.delete(sessionId);
      if (Date.now() - deletedAt > REIMPORT_WINDOW_MS) return;
      // Run after OpenCode's built-in `session.created` handler finishes marking `session.message:<id>` complete.
      queueMicrotask(() => {
        void restoreSession(sessionId);
      });
    },
    restoreSession,
  };
}
