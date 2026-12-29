import type { Plugin } from "@opencode/plugin/tui";
import {
  buildDashRunUrl,
  buildSelfAttachCommand,
  copyTextToClipboard,
  openAttachedInRex,
  openExternalUrl,
  resolveRexBinary,
  rexHostOf,
  type AttachHandoffTarget,
} from "./tui-handoff";

export interface PushRpcOut {
  readonly session_id: string;
  readonly run_id?: string;
  readonly lease_id: string;
  readonly branch: string;
  readonly head_sha: string;
  readonly remote_url: string;
  readonly remote_directory: string;
  readonly transport: string;
  readonly attach_command: readonly string[];
  readonly resumed: boolean;
  readonly clean: boolean;
  readonly bus?: string;
}

/** Opens the pushed session, or offers the ways to, unless it should stay in the background. */
export async function presentPostPushHandoff(
  context: Plugin.Context,
  target: AttachHandoffTarget,
  res: PushRpcOut,
  background: boolean,
): Promise<void> {
  const modeTag = res.clean ? " (clean checkout)" : "";
  const resumeTag = res.resumed ? " · resumed" : "";
  const rexHost = rexHostOf(res.remote_url);
  const where = res.run_id !== undefined ? `run ${res.run_id.slice(-8)}` : rexHost !== null ? `${rexHost}:${res.remote_directory}` : res.remote_url;
  if (background) {
    context.ui.toast.show({
      title: `Teleported to ${rexHost ?? "Cloud"}`,
      message: `${where}${modeTag}${resumeTag}`,
      variant: "success",
      duration: 6000,
    });
    return;
  }

  if (resolveRexBinary() !== null) {
    const rex = await openAttachedInRex(target);
    if (rex.opened) {
      context.ui.toast.show({
        title: "Teleported & Attached in Rex",
        message: `${where}${modeTag}${resumeTag}`,
        variant: "success",
        duration: 5000,
      });
      return;
    }
  }

  const copyCmd = buildSelfAttachCommand(target).join(" ");
  const choice = await context.ui.dialog.select<"copy" | "dash" | "bg">({
    title: `Teleported${modeTag}${resumeTag}`,
    options: [
      { title: "Copy attach command", value: "copy", description: copyCmd },
      ...(res.run_id !== undefined
        ? [{ title: "Open run in Dash", value: "dash" as const, description: buildDashRunUrl(res.run_id, target.cloudApiUrl) }]
        : []),
      { title: "Keep running in background", value: "bg", description: "Pull back anytime with /teleport pull" },
    ],
  });
  if (choice === "copy") {
    const ok = await copyTextToClipboard(copyCmd);
    context.ui.toast.show({
      title: "Teleport",
      message: ok ? "Attach command copied to clipboard." : copyCmd,
      variant: ok ? "success" : "info",
      duration: 6000,
    });
  } else if (choice === "dash" && res.run_id !== undefined) {
    await openExternalUrl(buildDashRunUrl(res.run_id, target.cloudApiUrl));
  }
}
