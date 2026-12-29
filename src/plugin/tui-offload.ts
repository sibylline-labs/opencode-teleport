import type { Plugin } from "@opencode/plugin/tui";
import type { ParsedSlashArgs } from "./commands";
import { TeleportRpc } from "./rpc";
import { extractRpcError, resolveActiveSession, type SessionsSnapshot, type TuiTeleportCallbacks } from "./tui-actions";

function worksUnder(root: string, directory: string | null): boolean {
  return directory === null || directory === root || directory.startsWith(`${root}/`);
}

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
  const { rexHost } = parsed;
  const target = rexHost ?? "Cloud";
  // A batch to a Rex host shares one remote directory, so it takes this repository's sessions only.
  const candidates = rexHost === undefined ? snap.sessions : snap.sessions.filter((s) => worksUnder(snap.directory, s.directory));
  const skipped = snap.sessions.filter((s) => s.active).length - candidates.filter((s) => s.active).length;
  if (candidates.length === 0) {
    context.ui.toast.show({ title: "Teleport Offload", message: skipped > 0 ? `No session of this repository to offload; ${skipped} active elsewhere.` : "No local sessions available to offload.", variant: "info" });
    return;
  }

  let selectedIds: string[];
  if (parsed.all) {
    selectedIds = candidates.filter((s) => s.active && !s.isCurrent).map((s) => s.sessionId);
    if (selectedIds.length === 0) selectedIds = candidates.filter((s) => s.active).map((s) => s.sessionId);
  } else {
    const activeOthers = candidates.filter((s) => s.active && !s.isCurrent);
    const picked = await context.ui.dialog.select<string>({
      title: `Offload Sessions to ${target} (${parsed.clean ? "clean checkout" : "workspace"})`,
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
    message: `Offloading ${selectedIds.length} session(s) to ${target}…`,
    target,
  });
  try {
    const out = (await rpc.offload(
      {
        session_ids: selectedIds,
        clean: parsed.clean || (rexHost === undefined && (snap.detached || snap.dirty_count >= 10)),
        resume: !parsed.pause,
        force: parsed.force,
        ...(parsed.cloudUrl !== undefined ? { cloud_url: parsed.cloudUrl } : {}),
        ...(rexHost !== undefined ? { rex_host: rexHost } : {}),
        ...(rexHost !== undefined && parsed.remoteDir !== undefined ? { remote_dir: parsed.remoteDir } : {}),
      },
      callOpts,
    )) as { readonly succeeded: unknown[]; readonly failed: Array<{ readonly session_id: string; readonly message: string }> };
    const refreshed = (await rpc.sessions(sessionId !== undefined ? { current_session_id: sessionId } : {}, callOpts).catch(() => null)) as SessionsSnapshot | null;
    if (refreshed !== null) cb.syncLeases(refreshed.leases);
    if (rexHost !== undefined && parsed.remoteDir !== undefined && out.succeeded.length > 0) {
      cb.rexDirectories?.set(rexHost, location?.directory ?? "", parsed.remoteDir);
    }
    const [firstFailure] = out.failed;
    const failSummary = firstFailure !== undefined ? ` · ${out.failed.length} failed: ${firstFailure.message}` : "";
    const skipSummary = parsed.all && skipped > 0 ? ` · ${skipped} in other directories stayed` : "";
    context.ui.toast.show({
      title: "Teleport Offload Complete",
      message: `${out.succeeded.length} offloaded to ${target}${skipSummary}${failSummary}`,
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
