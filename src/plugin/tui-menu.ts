import type { Plugin } from "@opencode/plugin/tui";
import { parseSlashTeleportArgs, type ParsedSlashArgs } from "./commands";
import { TeleportRpc } from "./rpc";
import {
  extractRpcError,
  resolveActiveSession,
  runPullAction,
  runPushAction,
  type SessionsSnapshot,
  type TuiTeleportCallbacks,
} from "./tui-actions";
import { runAttachAction, runLoginFlow } from "./tui-attach";

export async function runOffloadAction(
  context: Plugin.Context,
  parsed: ParsedSlashArgs,
  cb: TuiTeleportCallbacks,
): Promise<void> {
  const { sessionId, location } = resolveActiveSession(context);
  const rpc = context.client.rpc(TeleportRpc);
  const callOpts = location !== undefined ? { location } : undefined;
  let snap: SessionsSnapshot;
  try {
    snap = (await rpc.sessions(sessionId !== undefined ? { current_session_id: sessionId } : {}, callOpts)) as SessionsSnapshot;
  } catch (err) {
    const e = extractRpcError(err);
    context.ui.toast.show({ title: `Teleport [${e.code}]`, message: e.message, variant: "error" });
    return;
  }
  const candidates = snap.sessions;
  if (candidates.length === 0) {
    context.ui.toast.show({ title: "Teleport Offload", message: "No local sessions available to offload.", variant: "info" });
    return;
  }

  let selectedIds: string[];
  if (parsed.all) {
    selectedIds = candidates.filter((s) => s.active && !s.isCurrent).map((s) => s.sessionId);
    if (selectedIds.length === 0) selectedIds = candidates.filter((s) => s.active).map((s) => s.sessionId);
  } else {
    const activeOthers = candidates.filter((s) => s.active && !s.isCurrent);
    const picked = await context.ui.dialog.select<string>({
      title: `Offload Sessions to Cloud (${parsed.clean ? "clean checkout" : "workspace"})`,
      options: [
        ...(activeOthers.length > 1
          ? [
              {
                title: `Offload all ${activeOthers.length} other active sessions`,
                value: "__ALL_ACTIVE_OTHERS__",
                description: activeOthers.map((s) => s.title).join(", ").slice(0, 80),
              },
            ]
          : []),
        ...candidates.map((s) => ({
          title: `${s.active ? "● " : "○ "}${s.title}${s.isCurrent ? " (this tab)" : ""}`,
          value: s.sessionId,
          description: `${s.sessionId}${s.directory ? ` · ${s.directory}` : ""}`,
        })),
      ],
    });
    if (picked === undefined) return;
    selectedIds = picked === "__ALL_ACTIVE_OTHERS__" ? activeOthers.map((s) => s.sessionId) : [picked];
  }
  if (selectedIds.length === 0) {
    context.ui.toast.show({ title: "Teleport Offload", message: "No active sessions to offload.", variant: "info" });
    return;
  }
  cb.beginProgress?.({
    operation: "offload",
    stage: "offloading",
    message: `Offloading ${selectedIds.length} session(s) to Cloud…`,
  });
  try {
    const out = (await rpc.offload(
      {
        session_ids: selectedIds,
        clean: parsed.clean || snap.detached || snap.dirty_count >= 10,
        resume: !parsed.pause,
        force: parsed.force,
        ...(parsed.cloudUrl !== undefined ? { cloud_url: parsed.cloudUrl } : {}),
      },
      callOpts,
    )) as { readonly succeeded: unknown[]; readonly failed: Array<{ readonly session_id: string; readonly message: string }> };
    const refreshed = (await rpc.sessions(sessionId !== undefined ? { current_session_id: sessionId } : {}, callOpts).catch(() => null)) as SessionsSnapshot | null;
    if (refreshed !== null) cb.syncLeases(refreshed.leases);
    const failSummary = out.failed.length > 0 ? ` · ${out.failed.length} failed` : "";
    context.ui.toast.show({
      title: "Teleport Offload Complete",
      message: `${out.succeeded.length} offloaded to Cloud${failSummary}`,
      variant: out.failed.length > 0 ? "warning" : "success",
      duration: 7000,
    });
  } catch (err) {
    const e = extractRpcError(err);
    context.ui.toast.show({ title: `Offload failed [${e.code}]`, message: e.message, variant: "error", duration: 8000 });
  } finally {
    cb.clearProgress?.();
  }
}

export async function dispatchTuiTeleport(
  context: Plugin.Context,
  rawInput: string | undefined,
  cb: TuiTeleportCallbacks,
): Promise<void> {
  let parsed: ParsedSlashArgs;
  try {
    parsed = parseSlashTeleportArgs(rawInput ?? "");
  } catch (err) {
    const e = extractRpcError(err);
    context.ui.toast.show({ title: "Teleport", message: e.message, variant: "warning" });
    return;
  }
  const { sessionId, location } = resolveActiveSession(context);
  const rpc = context.client.rpc(TeleportRpc);
  const callOpts = location !== undefined ? { location } : undefined;

  if (parsed.action === "login") {
    await runLoginFlow(context, location, parsed.cloudUrl);
    return;
  }
  if (parsed.action === "push") {
    await runPushAction(context, parsed, cb);
    return;
  }
  if (parsed.action === "pull") {
    await runPullAction(context, parsed, cb);
    return;
  }
  if (parsed.action === "attach") {
    await runAttachAction(context, parsed);
    return;
  }
  if (parsed.action === "offload") {
    await runOffloadAction(context, parsed, cb);
    return;
  }
  if (parsed.action === "status") {
    try {
      const snap = (await rpc.sessions(sessionId !== undefined ? { current_session_id: sessionId } : {}, callOpts)) as SessionsSnapshot;
      cb.syncLeases(snap.leases);
      const lease = sessionId !== undefined ? snap.leases.sessions[sessionId] : undefined;
      const handedCount = Object.values(snap.leases.sessions).filter((l) => l.state === "handed_off").length;
      context.ui.toast.show({
        title: "Teleport Status",
        message: `${snap.branch} (${snap.head_sha.slice(0, 8)}) · ${snap.dirty_count} dirty · lease=${lease?.state ?? "local_active"} · ${handedCount} in cloud`,
        variant: "info",
        duration: 6000,
      });
    } catch (err) {
      const e = extractRpcError(err);
      context.ui.toast.show({ title: `Teleport [${e.code}]`, message: e.message, variant: "error" });
    }
    return;
  }

  let snap: SessionsSnapshot | null = null;
  try {
    snap = (await rpc.sessions(sessionId !== undefined ? { current_session_id: sessionId } : {}, callOpts)) as SessionsSnapshot;
    cb.syncLeases(snap.leases);
  } catch {
    snap = null;
  }
  const currentLease = sessionId !== undefined ? snap?.leases.sessions[sessionId] : undefined;
  const isHandedOff = currentLease?.state === "handed_off";
  const preferClean = (snap?.detached ?? false) || (snap?.dirty_count ?? 0) >= 10;
  const activeOtherCount = (snap?.sessions ?? []).filter((s) => s.active && !s.isCurrent).length;
  const subtitle = snap !== null ? `${snap.branch} · ${snap.dirty_count} dirty` : "Teleport";

  const choice = await context.ui.dialog.select<string>({
    title: `Teleport (${subtitle})`,
    options: [
      ...(isHandedOff
        ? [
            { title: "Re-attach to Cloud session", value: "attach", description: currentLease.remote?.runId ?? currentLease.remote?.url ?? "Open attached terminal" },
            { title: "Pull session back to local", value: "pull", description: "Export transcript & workspace back locally" },
          ]
        : preferClean
          ? [
              { title: "Push to Cloud (clean checkout — transcript only)", value: "cloud-clean", description: `Recommended: skips ${snap?.dirty_count ?? 0} dirty local files` },
              { title: "Push to Cloud (include dirty workspace)", value: "cloud", description: "Uploads unpushed commits, patches & untracked files" },
            ]
          : [
              { title: "Push this session to Cloud", value: "cloud", description: "Uploads dirty workspace + live transcript to Demeter Cloud" },
              { title: "Push to Cloud (clean checkout — transcript only)", value: "cloud-clean", description: "Clone clean origin branch + live transcript only" },
            ]),
      {
        title: activeOtherCount > 0 ? `Offload active local sessions (${activeOtherCount} running)` : "Offload local sessions to Cloud…",
        value: "offload",
        description: "Move parallel local sessions to Cloud in background",
      },
      { title: "Status & leases", value: "status", description: "Inspect branch, dirty count, and active cloud leases" },
      ...(snap !== null && !snap.cloud_authenticated
        ? [{ title: "Sign in to Sibylline Cloud", value: "login", description: snap.cloud_api_url }]
        : []),
    ],
  });
  if (choice === undefined) return;
  if (choice === "cloud") await dispatchTuiTeleport(context, "cloud", cb);
  else if (choice === "cloud-clean") await dispatchTuiTeleport(context, "cloud --clean", cb);
  else if (choice === "pull") await dispatchTuiTeleport(context, "pull", cb);
  else if (choice === "attach") await dispatchTuiTeleport(context, "attach", cb);
  else if (choice === "offload") await dispatchTuiTeleport(context, "offload", cb);
  else if (choice === "status") await dispatchTuiTeleport(context, "status", cb);
  else if (choice === "login") await dispatchTuiTeleport(context, "login", cb);
}
