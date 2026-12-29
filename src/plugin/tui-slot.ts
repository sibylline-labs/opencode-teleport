import type { Plugin } from "@opencode/plugin/tui";

export interface ActiveTeleportProgress {
  readonly operation: "push" | "pull" | "offload";
  readonly sessionId?: string;
  readonly stage: string;
  readonly message: string;
  /** Where the session is going: a Rex host label, "Cloud" when absent, or empty when not known. */
  readonly target?: string;
  readonly runId?: string;
  readonly startedAt: number;
  readonly tick: number;
}

export interface HandedOffBadgeState {
  sessions: Record<string, { readonly label: string; readonly runId?: string }>;
  active: ActiveTeleportProgress | null;
}

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

export function formatActiveProgressLine(active: ActiveTeleportProgress, nowMs: number = Date.now()): string {
  const frame = SPINNER_FRAMES[active.tick % SPINNER_FRAMES.length]!;
  const elapsedS = Math.max(0, Math.floor((nowMs - active.startedAt) / 1000));
  const target = active.target ?? "Cloud";
  const toTarget = target.length > 0 ? ` to ${target}` : "";
  const verb =
    active.operation === "pull"
      ? "Pulling back locally"
      : `${active.operation === "offload" ? "Offloading" : "Teleporting"}${toTarget}`;
  const runSuffix = active.runId !== undefined ? ` · ${active.runId.slice(-6)}` : "";
  return `${frame} ${verb} (${elapsedS}s) · ${active.message}${runSuffix}`;
}

export function formatCompactProgressLine(active: ActiveTeleportProgress, nowMs: number = Date.now()): string {
  const frame = SPINNER_FRAMES[active.tick % SPINNER_FRAMES.length]!;
  const elapsedS = Math.max(0, Math.floor((nowMs - active.startedAt) / 1000));
  const verb = active.operation === "pull" ? "Pulling" : active.operation === "offload" ? "Offloading" : "Teleporting";
  return `${frame} ${verb} · ${elapsedS}s`;
}

interface OpenTuiSolidRuntime {
  readonly createComponent?: (comp: unknown, props: Record<string, unknown>) => unknown;
  readonly createElement?: (tag: string) => unknown;
  readonly insert?: (parent: unknown, accessor: () => unknown) => void;
  readonly insertNode?: (parent: unknown, child: unknown) => void;
  readonly setProp?: (node: unknown, key: string, value: unknown) => void;
}

interface SolidJsRuntime {
  readonly Show?: unknown;
  readonly createMemo?: <T>(fn: () => T) => () => T;
  readonly createEffect?: (fn: () => void) => void;
}

export interface MountedTeleportSlots {
  readonly mounted: boolean;
  readonly stop: () => void;
}

/**
 * Mounts reactive `@opentui/solid` slots for:
 * 1. `session.composer.top`: persistent animated progress banner during push/pull/offload (zero dead air)
 * 2. `prompt.footer.status`: compact live spinner while active, or `[cloud · <run>]` badge while handed off
 * 3. `home.footer.status`: live spinner on Home during pull tab re-open or Home-initiated pulls
 *
 * Loads `@opentui/solid` and `solid-js` at runtime so the package keeps zero compile-time UI peer
 * dependencies and degrades cleanly in headless test hosts.
 */
export async function mountTeleportSlots(
  context: Plugin.Context,
  opts: {
    readonly state: HandedOffBadgeState;
    readonly onTabsObserved?: () => void;
    /** Imports `@opentui/solid` and `solid-js`. The entry file passes it in, since OpenCode supplies them only there. */
    readonly loadUi: () => Promise<{ readonly ui: unknown; readonly solid: unknown }>;
  },
): Promise<MountedTeleportSlots> {
  let uiSolid: OpenTuiSolidRuntime | null = null;
  let solidJs: SolidJsRuntime | null = null;
  try {
    const loaded = await opts.loadUi();
    uiSolid = loaded.ui as OpenTuiSolidRuntime;
    solidJs = loaded.solid as SolidJsRuntime;
  } catch {
    return { mounted: false, stop: () => {} };
  }
  if (
    typeof uiSolid.createComponent !== "function" ||
    typeof uiSolid.createElement !== "function" ||
    typeof uiSolid.insert !== "function" ||
    typeof uiSolid.insertNode !== "function" ||
    typeof uiSolid.setProp !== "function" ||
    solidJs.Show === undefined ||
    typeof solidJs.createMemo !== "function"
  ) {
    return { mounted: false, stop: () => {} };
  }

  const { createComponent, createElement, insert, insertNode, setProp } = uiSolid;
  const { Show, createMemo, createEffect } = solidJs;
  const stops: Array<() => void> = [];

  const accentColor = () => {
    const theme = context.theme as unknown as {
      readonly status?: { readonly info?: unknown };
      readonly accent?: { readonly base?: unknown };
      readonly text: { readonly base: unknown; readonly muted?: unknown };
    };
    return theme.status?.info ?? theme.accent?.base ?? theme.text.base;
  };
  const mutedColor = () => context.theme.text.muted ?? context.theme.text.base;

  const renderReactiveBanner = (readLabel: () => string, color: () => unknown, withPadding: boolean) => {
    const label = createMemo(readLabel);
    return createComponent(Show, {
      get when() {
        return label().length > 0;
      },
      get children() {
        const box = createElement("box");
        const text = createElement("text");
        insertNode(box, text);
        setProp(box, "flexShrink", 0);
        if (withPadding) {
          setProp(box, "paddingLeft", 1);
          setProp(box, "paddingRight", 1);
        }
        setProp(text, "wrapMode", "none");
        setProp(text, "fg", color());
        insert(text, label);
        return box;
      },
    }) as never;
  };

  try {
    // 1. Prominent persistent progress banner right above the session composer
    stops.push(
      context.ui.slot({
        prepend: "session.composer.top",
        render: () => {
          if (typeof createEffect === "function" && opts.onTabsObserved !== undefined) {
            createEffect(() => {
              if (context.ui.tabs.enabled()) void context.ui.tabs.list().length;
              void context.ui.router.current();
              opts.onTabsObserved?.();
            });
          }
          return renderReactiveBanner(
            () => {
              const active = opts.state.active;
              if (active === null) return "";
              void active.tick;
              return formatActiveProgressLine(active);
            },
            accentColor,
            true,
          );
        },
      }),
    );

    // 2. Prompt footer status: live compact spinner when busy, otherwise `[cloud · <run>]` badge
    stops.push(
      context.ui.slot({
        append: "prompt.footer.status",
        render: (input) =>
          renderReactiveBanner(
            () => {
              const active = opts.state.active;
              if (active !== null) {
                void active.tick;
                return ` ${formatCompactProgressLine(active)}`;
              }
              if (input.sessionID === undefined) return "";
              const entry = opts.state.sessions[input.sessionID];
              return entry !== undefined ? ` [${entry.label}]` : "";
            },
            () => (opts.state.active !== null ? accentColor() : mutedColor()),
            false,
          ),
      }),
    );

    // 3. Home footer status: keeps progress visible during pull tab transitions or Home-initiated pulls
    stops.push(
      context.ui.slot({
        append: "home.footer.status",
        render: () =>
          renderReactiveBanner(
            () => {
              const active = opts.state.active;
              if (active === null) return "";
              void active.tick;
              return ` ${formatActiveProgressLine(active)}`;
            },
            accentColor,
            false,
          ),
      }),
    );
  } catch {
    for (const stop of stops) stop();
    return { mounted: false, stop: () => {} };
  }

  return {
    mounted: stops.length > 0,
    stop: () => {
      for (const stop of stops) {
        try {
          stop();
        } catch {
          // Ignore host teardown errors
        }
      }
    },
  };
}
