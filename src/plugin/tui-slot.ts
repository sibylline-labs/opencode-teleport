import type { Plugin } from "@opencode/plugin/tui";

export interface HandedOffBadgeState {
  sessions: Record<string, { readonly label: string; readonly runId?: string }>;
}

interface OpenTuiSolidRuntime {
  readonly createElement?: (tag: string) => unknown;
  readonly createTextNode?: (text: string) => unknown;
  readonly insertNode?: (parent: unknown, child: unknown) => void;
  readonly setProp?: (node: unknown, key: string, value: unknown) => void;
}

/**
 * Optionally registers a `prompt.footer.status` badge showing `[cloud · <run>]` while
 * the active session is handed off. Dynamically loads `@opentui/solid` at runtime so
 * the package keeps zero compile-time UI peer dependencies.
 */
export async function mountTeleportStatusSlot(
  context: Plugin.Context,
  readBadge: (sessionID: string | undefined) => string | null,
): Promise<() => void> {
  let solid: OpenTuiSolidRuntime | null = null;
  try {
    const modName = "@opentui/solid";
    solid = (await import(modName)) as OpenTuiSolidRuntime;
  } catch {
    return () => {};
  }
  if (
    typeof solid.createElement !== "function" ||
    typeof solid.createTextNode !== "function" ||
    typeof solid.insertNode !== "function" ||
    typeof solid.setProp !== "function"
  ) {
    return () => {};
  }

  const { createElement, createTextNode, insertNode, setProp } = solid;
  try {
    return context.ui.slot({
      append: "prompt.footer.status",
      render: (input) => {
        const label = readBadge(input.sessionID);
        if (label === null) return null as never;
        const node = createElement("text");
        setProp(node, "fg", context.theme.text.muted ?? context.theme.text.base);
        insertNode(node, createTextNode(` ${label}`));
        return node as never;
      },
    });
  } catch {
    return () => {};
  }
}
