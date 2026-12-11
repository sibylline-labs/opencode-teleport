import type { Plugin } from "@opencode/plugin/tui";
import type { LeaseStoreDocument } from "../core/index";
import type { ParsedSlashArgs } from "./commands";
import { TeleportRpc } from "./rpc";
import { runLoginFlow } from "./tui-attach";
import {
  buildDashRunUrl,
  buildSelfAttachCommand,
  copyTextToClipboard,
  openAttachedInRex,
  openExternalUrl,
  resolveRexBinary,
  type AttachHandoffTarget,
} from "./tui-handoff";

export interface SessionsSnapshot {
  readonly directory: string;
  readonly branch: string;
  readonly head_sha: string;
  readonly dirty_count: number;
  readonly detached: boolean;
  readonly cloud_authenticated: boolean;
  readonly cloud_api_url: string;
  readonly leases: LeaseStoreDocument;
  readonly sessions: ReadonlyArray<{
    readonly sessionId: string;
    readonly title: string;
    readonly directory: string | null;
    readonly active: boolean;
    readonly isCurrent: boolean;
  }>;
}

interface PushRpcOut {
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

interface PullRpcOut {
  readonly session_id: string;
  readonly run_id?: string;
  readonly branch: string;
  readonly head_sha: string;
  readonly message_count: number;
  readonly clean: boolean;
}

export interface TuiTeleportCallbacks {
  readonly syncLeases: (leases: LeaseStoreDocument) => void;
}

export function extractRpcError(err: unknown): { readonly code: string; readonly message: string } {
  if (typeof err === "object" && err !== null) {
    const rec = err as Record<string, unknown>;
    const data = typeof rec["data"] === "object" && rec["data"] !== null ? (rec["data"] as Record<string, unknown>) : undefined;
    const code = typeof data?.["code"] === "string" ? data["code"] : typeof rec["code"] === "string" ? rec["code"] : "teleport_error";
    const message = typeof rec["message"] === "string" ? rec["message"] : String(err);
    return { code, message };
  }
  return { code: "teleport_error", message: err instanceof Error ? err.message : String(err) };
}

export function resolveActiveSession(context: Plugin.Context): {
  readonly sessionId: string | undefined;
  readonly location: { readonly directory: string } | undefined;
} {
  const route = context.ui.router.current();
  const activeTab = context.ui.tabs.enabled() ? context.ui.tabs.list().find((t) => t.active)?.sessionID : undefined;
  const sessionId = route.type === "session" ? route.sessionID : activeTab;
  const info = sessionId !== undefined ? context.data.session.get(sessionId) : undefined;
  const location = info?.location ?? context.location ?? context.data.location.default();
  return { sessionId, location };
}

async function presentPostPushHandoff(
  context: Plugin.Context,
  target: AttachHandoffTarget,
  res: PushRpcOut,
  background: boolean,
): Promise<void> {
  const modeTag = res.clean ? " (clean checkout)" : "";
  const resumeTag = res.resumed ? " · resumed" : "";
  if (background) {
    context.ui.toast.show({
      title: "Teleported to Cloud",
      message: `${res.run_id ? `run ${res.run_id.slice(-8)}` : res.remote_url}${modeTag}${resumeTag}`,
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
        message: `${res.run_id ? `run ${res.run_id.slice(-8)}` : res.remote_url}${modeTag}${resumeTag}`,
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

export async function runPushAction(
  context: Plugin.Context,
  parsed: ParsedSlashArgs,
  cb: TuiTeleportCallbacks,
): Promise<void> {
  const { sessionId, location } = resolveActiveSession(context);
  if (sessionId === undefined) {
    context.ui.toast.show({ title: "Teleport", message: "Open a session first to teleport it.", variant: "warning" });
    return;
  }
  const rpc = context.client.rpc(TeleportRpc);
  const callOpts = location !== undefined ? { location } : undefined;
  try {
    const res = (await rpc.push(
      {
        session_id: sessionId,
        ...(parsed.invokedAs !== undefined ? { invoked_as: parsed.invokedAs } : {}),
        clean: parsed.clean,
        resume: !parsed.pause,
        force: parsed.force,
        ...(parsed.remoteUrl !== undefined ? { remote_url: parsed.remoteUrl } : {}),
        ...(parsed.remoteDir !== undefined ? { remote_dir: parsed.remoteDir } : {}),
        ...(parsed.cloudUrl !== undefined ? { cloud_url: parsed.cloudUrl } : {}),
        ...(parsed.sshHost !== undefined ? { ssh_host: parsed.sshHost } : {}),
        ...(parsed.transport !== undefined ? { transport: parsed.transport } : {}),
      },
      callOpts,
    )) as PushRpcOut;
    const snap = (await rpc.sessions({ current_session_id: sessionId }, callOpts).catch(() => null)) as SessionsSnapshot | null;
    if (snap !== null) cb.syncLeases(snap.leases);
    await presentPostPushHandoff(
      context,
      {
        sessionId: res.session_id,
        ...(res.run_id !== undefined ? { runId: res.run_id } : {}),
        remoteUrl: res.remote_url,
        remoteDirectory: res.remote_directory,
        ...(parsed.cloudUrl !== undefined ? { cloudApiUrl: parsed.cloudUrl } : {}),
        ...(location?.directory !== undefined ? { directory: location.directory } : {}),
      },
      res,
      parsed.background,
    );
  } catch (err) {
    const e = extractRpcError(err);
    if (e.code === "auth_required") {
      const ok = await context.ui.dialog.confirm({
        title: "Sign in to Sibylline Cloud?",
        message: `${e.message}\n\nStart browser device sign-in now?`,
        label: { confirm: "Sign in", cancel: "Cancel" },
      });
      if (ok && (await runLoginFlow(context, location, parsed.cloudUrl))) {
        await runPushAction(context, parsed, cb);
      }
      return;
    }
    const isSessionOnlyFailure =
      e.message.includes("session transcript") || e.message.includes("(session:");
    if (!parsed.clean && !isSessionOnlyFailure && (e.code === "secret_detected" || e.code === "size_limit_exceeded")) {
      const retryClean = await context.ui.dialog.confirm({
        title: e.code === "secret_detected" ? "Local secret blocked dirty push" : "Dirty workspace exceeds 16 MiB",
        message: `${e.message}\n\nRetry with clean checkout (transcript only, skips local dirty files)?`,
        label: { confirm: "Push clean checkout", cancel: "Cancel" },
      });
      if (retryClean) {
        await runPushAction(context, { ...parsed, clean: true }, cb);
      }
      return;
    }
    context.ui.toast.show({ title: `Teleport failed [${e.code}]`, message: e.message, variant: "error", duration: 8000 });
  }
}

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

export async function runPullAction(
  context: Plugin.Context,
  parsed: ParsedSlashArgs,
  cb: TuiTeleportCallbacks,
): Promise<void> {
  const { sessionId, location } = resolveActiveSession(context);
  const rpc = context.client.rpc(TeleportRpc);
  const callOpts = location !== undefined ? { location } : undefined;
  try {
    const res = (await rpc.pull(
      {
        ...(sessionId !== undefined ? { session_id: sessionId } : {}),
        ...(parsed.runId !== undefined ? { run_id: parsed.runId } : {}),
        clean: parsed.clean,
        force: parsed.force,
        ...(parsed.remoteUrl !== undefined ? { remote_url: parsed.remoteUrl } : {}),
        ...(parsed.remoteDir !== undefined ? { remote_dir: parsed.remoteDir } : {}),
        ...(parsed.cloudUrl !== undefined ? { cloud_url: parsed.cloudUrl } : {}),
        ...(parsed.sshHost !== undefined ? { ssh_host: parsed.sshHost } : {}),
        ...(parsed.transport !== undefined ? { transport: parsed.transport } : {}),
      },
      callOpts,
    )) as PullRpcOut;
    await resyncSessionAfterPull(context, res.session_id);
    const snap = (await rpc.sessions({ current_session_id: res.session_id }, callOpts).catch(() => null)) as SessionsSnapshot | null;
    if (snap !== null) cb.syncLeases(snap.leases);
    context.ui.toast.show({
      title: "Pulled Back Locally",
      message: `${res.branch} (${res.head_sha.slice(0, 8)}) · ${res.message_count} messages${res.clean ? " · transcript only" : ""}`,
      variant: "success",
      duration: 5000,
    });
  } catch (err) {
    const e = extractRpcError(err);
    context.ui.toast.show({ title: `Teleport pull failed [${e.code}]`, message: e.message, variant: "error", duration: 8000 });
  }
}
