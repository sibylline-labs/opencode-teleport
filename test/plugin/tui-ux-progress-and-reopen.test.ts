// admits: unit: pins persistent live progress heartbeat/spinner formatting and automatic tab reopening with exact slot restoration across TUI and external CLI pulls
import { describe, expect, test } from "bun:test";
import type { Plugin } from "@opencode/plugin/tui";
import { createProgressController } from "../../src/plugin/tui-progress";
import { createPullReopenTracker } from "../../src/plugin/tui-reopen";
import {
  formatActiveProgressLine,
  formatCompactProgressLine,
  type HandedOffBadgeState,
} from "../../src/plugin/tui-slot";

interface MockTab {
  sessionID: string;
  active: boolean;
  busy: boolean;
  attention: boolean;
}

function createFakeTuiContext(opts: {
  readonly tabsEnabled: boolean;
  readonly initialTabs: MockTab[];
  readonly initialRoute: { readonly type: "home" } | { readonly type: "session"; readonly sessionID: string };
}) {
  const tabs: MockTab[] = opts.initialTabs.map((t) => ({ ...t }));
  let route = opts.initialRoute;
  const ops: string[] = [];
  const toasts: Array<{ title?: string; message: string; variant?: string; sessionID?: string }> = [];

  const context = {
    data: {
      session: {
        invalidate: (id: string) => ops.push(`session.invalidate:${id}`),
        sync: async (id: string) => {
          ops.push(`session.sync:${id}`);
        },
        message: {
          invalidate: (id: string) => ops.push(`message.invalidate:${id}`),
          sync: async (id: string) => {
            ops.push(`message.sync:${id}`);
          },
        },
      },
    },
    ui: {
      toast: {
        show: (t: { title?: string; message: string; variant?: string; sessionID?: string }) => toasts.push(t),
      },
      router: {
        current: () => route,
        navigate: (dest: { type: "home" } | { type: "session"; sessionID: string }) => {
          route = dest;
          ops.push(dest.type === "session" ? `router.navigate:${dest.sessionID}` : "router.navigate:home");
        },
      },
      tabs: {
        enabled: () => opts.tabsEnabled,
        list: () => tabs,
        open: (sid: string) => {
          ops.push(`tabs.open:${sid}`);
          if (!tabs.some((t) => t.sessionID === sid)) {
            tabs.push({ sessionID: sid, active: false, busy: false, attention: false });
          }
          return true;
        },
        focus: (sid: string) => {
          ops.push(`tabs.focus:${sid}`);
          for (const t of tabs) t.active = false;
          const existing = tabs.find((t) => t.sessionID === sid);
          if (existing) {
            existing.active = true;
          } else {
            tabs.push({ sessionID: sid, active: true, busy: false, attention: false });
          }
          return true;
        },
        move: (sid: string, index: number) => {
          ops.push(`tabs.move:${sid}:${index}`);
          const cur = tabs.findIndex((t) => t.sessionID === sid);
          if (cur < 0) return false;
          const [item] = tabs.splice(cur, 1);
          tabs.splice(Math.max(0, Math.min(index, tabs.length)), 0, item!);
          return true;
        },
        close: (sid?: string) => {
          const idx = sid !== undefined ? tabs.findIndex((t) => t.sessionID === sid) : tabs.findIndex((t) => t.active);
          if (idx >= 0) tabs.splice(idx, 1);
          return idx >= 0;
        },
      },
    },
  } as unknown as Plugin.Context;

  return {
    context,
    ops,
    toasts,
    tabs,
    setRoute: (next: { readonly type: "home" } | { readonly type: "session"; readonly sessionID: string }) => {
      route = next;
    },
  };
}

describe("TUI live progress indicator and pull auto-reopen", () => {
  // admits: unit: pins spinner ticking, stable elapsed start timestamp across RPC stages, heartbeat fallback toast, and completion cleanup so long cloud operations never go silent
  test("progress controller ticks spinner, preserves elapsed start time across stages, emits heartbeat fallback, and clears cleanly", async () => {
    const { context, toasts } = createFakeTuiContext({
      tabsEnabled: false,
      initialTabs: [],
      initialRoute: { type: "home" },
    });
    const state: HandedOffBadgeState = { sessions: {}, active: null };
    const update = (fn: (d: HandedOffBadgeState) => void) => fn(state);

    const ctrl = createProgressController(context, state, update, { tickMs: 20, heartbeatMs: 55 });
    try {
      ctrl.begin({
        operation: "push",
        sessionId: "ses_01progress0000000001",
        stage: "starting",
        message: "Starting clean Cloud teleport…",
      });
      expect(state.active).not.toBeNull();
      const startedAt = state.active!.startedAt;

      ctrl.onRpcEvent({
        operation: "push",
        session_id: "ses_01progress0000000001",
        stage: "provisioning",
        message: "Hydrating repo & importing transcript…",
        run_id: "01M9PROGRESSRUN000000001",
      });
      expect(state.active?.startedAt).toBe(startedAt);
      expect(state.active?.runId).toBe("01M9PROGRESSRUN000000001");

      // Wait long enough for ticks + fallback heartbeat toast (slots not mounted)
      await Bun.sleep(95);
      expect(state.active!.tick).toBeGreaterThanOrEqual(2);
      expect(toasts.some((t) => t.title === "Teleport in progress")).toBe(true);

      const line = formatActiveProgressLine(state.active!, startedAt + 18_400);
      expect(line).toContain("Teleporting to Cloud (18s)");
      expect(line).toContain("Hydrating repo & importing transcript…");
      expect(line).toContain("000001");
      expect(formatCompactProgressLine(state.active!, startedAt + 18_400)).toContain("Teleporting · 18s");

      ctrl.onRpcEvent({ operation: "push", stage: "completed", message: "Teleport complete." });
      expect(state.active).toBeNull();
    } finally {
      ctrl.dispose();
    }
  });

  // admits: unit: proves TUI pull auto-reopens the closed session tab back at its exact pre-delete index after invalidate+sync
  test("auto-reopens closed session tab back to its exact pre-delete index on TUI pull", async () => {
    const sid = "ses_01pullreopen00000001";
    const { context, ops, tabs, setRoute } = createFakeTuiContext({
      tabsEnabled: true,
      initialTabs: [
        { sessionID: "ses_tab_0", active: false, busy: false, attention: false },
        { sessionID: "ses_tab_1", active: false, busy: false, attention: false },
        { sessionID: sid, active: true, busy: false, attention: false },
        { sessionID: "ses_tab_3", active: false, busy: false, attention: false },
      ],
      initialRoute: { type: "session", sessionID: sid },
    });

    const tracker = createPullReopenTracker(context);
    tracker.markPullStarting(sid);

    // Simulate OpenCode closing the tab & routing to Home when DELETE /api/session/:id fires
    tabs.splice(2, 1);
    setRoute({ type: "home" });
    tracker.onSessionDeleted(sid);

    // Simulate POST /import emitting session.created + pull completing
    tracker.onSessionCreated(sid);
    await Promise.resolve();
    await tracker.restoreSession(sid, { focus: true });

    // Resynced before navigating, re-focused, and moved back into exact original slot (index 2)!
    expect(ops.indexOf(`message.invalidate:${sid}`)).toBeGreaterThanOrEqual(0);
    expect(ops.indexOf(`message.sync:${sid}`)).toBeGreaterThan(ops.indexOf(`message.invalidate:${sid}`));
    expect(ops).toContain(`tabs.focus:${sid}`);
    expect(ops).toContain(`tabs.move:${sid}:2`);
    expect(ops).toContain(`router.navigate:${sid}`);
    expect(tabs.map((t) => t.sessionID)).toEqual(["ses_tab_0", "ses_tab_1", sid, "ses_tab_3"]);
    expect(tabs[2]!.active).toBe(true);
  });

  // admits: unit: proves pre-delete tab snapshot survives host listener ordering on external CLI pulls and restores exact tab position
  test("reopens closed tab even for external CLI pull when host removes tab before plugin hears session.deleted", async () => {
    const sid = "ses_01extpull00000000001";
    const { context, tabs, setRoute } = createFakeTuiContext({
      tabsEnabled: true,
      initialTabs: [
        { sessionID: "ses_tab_0", active: false, busy: false, attention: false },
        { sessionID: sid, active: true, busy: false, attention: false },
        { sessionID: "ses_tab_2", active: false, busy: false, attention: false },
      ],
      initialRoute: { type: "session", sessionID: sid },
    });

    const tracker = createPullReopenTracker(context);
    // Initial snapshot captured while tab was open (e.g. from reactive tab observer or pull progress event)
    tracker.snapshotOpenTabs();

    // OpenCode's internal session.deleted handler closes tab BEFORE our plugin listener fires
    tabs.splice(1, 1);
    setRoute({ type: "home" });
    tracker.onSessionDeleted(sid);
    tracker.onSessionCreated(sid);
    await Bun.sleep(10);

    expect(tabs.map((t) => t.sessionID)).toEqual(["ses_tab_0", sid, "ses_tab_2"]);
    expect(tabs[1]!.active).toBe(true);
  });

  // admits: unit: verifies background tabs reopen without stealing focus while Home-initiated pulls focus the pulled session
  test("reopens background tab without stealing focus, and focuses pulled session when invoked from Home", async () => {
    const bgSid = "ses_01bgpull000000000001";
    const { context, ops, tabs } = createFakeTuiContext({
      tabsEnabled: true,
      initialTabs: [
        { sessionID: bgSid, active: false, busy: false, attention: false },
        { sessionID: "ses_foreground", active: true, busy: false, attention: false },
      ],
      initialRoute: { type: "session", sessionID: "ses_foreground" },
    });

    const tracker = createPullReopenTracker(context);
    tracker.markPullProgress(bgSid);
    tabs.splice(0, 1);
    tracker.onSessionDeleted(bgSid);
    tracker.onSessionCreated(bgSid);
    await Bun.sleep(10);

    expect(ops).toContain(`tabs.open:${bgSid}`);
    expect(ops).not.toContain(`tabs.focus:${bgSid}`);
    expect(tabs.map((t) => t.sessionID)).toEqual([bgSid, "ses_foreground"]);
    expect(tabs[1]!.active).toBe(true);

    // Home-initiated pull focuses the newly pulled session automatically
    const homePullSid = "ses_01homepull0000000001";
    const homeEnv = createFakeTuiContext({
      tabsEnabled: true,
      initialTabs: [],
      initialRoute: { type: "home" },
    });
    const homeTracker = createPullReopenTracker(homeEnv.context);
    homeTracker.markPullStarting(undefined);
    await homeTracker.restoreSession(homePullSid, { focus: true });
    expect(homeEnv.ops).toContain(`tabs.focus:${homePullSid}`);
    expect(homeEnv.ops).toContain(`router.navigate:${homePullSid}`);
  });
});
