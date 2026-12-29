import type { Plugin } from "@opencode/plugin/tui";
import type { ParsedSlashArgs } from "./commands";
import { TeleportRpc } from "./rpc";
import {
  extractRpcError,
  resolveActiveSession,
  type SessionsSnapshot,
} from "./tui-actions";
import {
  buildSelfAttachCommand,
  copyTextToClipboard,
  openAttachedInRex,
  resolveRexBinary,
  rexHostOf,
  type AttachHandoffTarget,
} from "./tui-handoff";

export async function runLoginFlow(
  context: Plugin.Context,
  location: { readonly directory: string } | undefined,
  cloudUrl?: string,
): Promise<boolean> {
  const rpc = context.client.rpc(TeleportRpc);
  context.ui.toast.show({
    title: "Teleport Login",
    message: "Starting browser sign-in…",
    variant: "info",
    duration: 6000,
  });
  try {
    const res = (await rpc.login(
      { ...(cloudUrl !== undefined ? { cloud_url: cloudUrl } : {}) },
      location !== undefined ? { location } : undefined,
    )) as { readonly api_url: string };
    context.ui.toast.show({ title: "Teleport", message: `Signed in to ${res.api_url}`, variant: "success", duration: 4000 });
    return true;
  } catch (err) {
    const e = extractRpcError(err);
    context.ui.toast.show({ title: `Teleport login failed [${e.code}]`, message: e.message, variant: "error", duration: 7000 });
    return false;
  }
}

export async function runAttachAction(context: Plugin.Context, parsed: ParsedSlashArgs): Promise<void> {
  const { sessionId, location } = resolveActiveSession(context);
  const rpc = context.client.rpc(TeleportRpc);
  const callOpts = location !== undefined ? { location } : undefined;
  let runId = parsed.runId;
  let targetSessionId = sessionId;
  let remoteUrl = parsed.remoteUrl;
  let remoteDirectory = parsed.remoteDir;
  let cloudApiUrl = parsed.cloudUrl;
  try {
    const snap = (await rpc.sessions(sessionId !== undefined ? { current_session_id: sessionId } : {}, callOpts)) as SessionsSnapshot;
    const lease = sessionId !== undefined ? snap.leases.sessions[sessionId] : undefined;
    const fallback = lease?.state === "handed_off" ? lease : Object.values(snap.leases.sessions).find((l) => l.state === "handed_off");
    if (fallback !== undefined) {
      targetSessionId ??= fallback.session_id;
      runId ??= fallback.remote?.runId;
      remoteUrl ??= fallback.remote?.url;
      remoteDirectory ??= fallback.remote?.directory;
      cloudApiUrl ??= fallback.remote?.cloudApiUrl;
    }
  } catch {
    // Fall back to explicit args
  }
  if (targetSessionId === undefined || (runId === undefined && remoteUrl === undefined)) {
    context.ui.toast.show({ title: "Teleport", message: "No handed-off session found to attach.", variant: "warning" });
    return;
  }
  const target: AttachHandoffTarget = {
    sessionId: targetSessionId,
    ...(runId !== undefined ? { runId } : {}),
    ...(remoteUrl !== undefined ? { remoteUrl } : {}),
    ...(remoteDirectory !== undefined ? { remoteDirectory } : {}),
    ...(cloudApiUrl !== undefined ? { cloudApiUrl } : {}),
    ...(location?.directory !== undefined ? { directory: location.directory } : {}),
  };
  if (resolveRexBinary() !== null) {
    const rex = await openAttachedInRex(target);
    if (rex.opened) {
      context.ui.toast.show({ title: "Teleport", message: `Opened the session on ${rexHostOf(remoteUrl) ?? "Cloud"} in Rex.`, variant: "success" });
      return;
    }
  }
  const cmd = buildSelfAttachCommand(target).join(" ");
  const copied = await copyTextToClipboard(cmd);
  context.ui.toast.show({
    title: "Teleport Attach",
    message: copied ? `Copied: ${cmd}` : cmd,
    variant: "info",
    duration: 8000,
  });
}
