import type { Plugin } from "@opencode/plugin/tui";
import { parseSlashTeleportArgs, type ParsedSlashArgs } from "./commands";
import type { RexHost } from "../transport/index";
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
import { rexHostOf } from "./tui-handoff";
import { runOffloadAction } from "./tui-offload";
import { findNamedHost, loadRexHosts, withRemoteDirectory } from "./tui-rex";

const NO_FLAGS = { clean: false, background: false, pause: false, all: false, force: false } as const;
const REX_CHOICE = "rex:";

/** Runs a push or offload to a Rex host that is known to exist, once its directory is settled. */
async function sendToRexHost(
  context: Plugin.Context,
  parsed: ParsedSlashArgs,
  host: string,
  cb: TuiTeleportCallbacks,
): Promise<void> {
  const ready = await withRemoteDirectory(context, parsed, host, cb);
  if (ready === undefined) return;
  await (ready.action === "offload" ? runOffloadAction : runPushAction)(context, ready, cb);
}

/** Asks where to offload to when there is a choice. Returns a Rex host, null for the cloud, or undefined if cancelled. */
async function chooseOffloadTarget(context: Plugin.Context, hosts: readonly RexHost[]): Promise<string | null | undefined> {
  if (hosts.length === 0) return null;
  const choice = await context.ui.dialog.select<string>({
    title: "Offload local sessions to",
    options: [
      { title: "Sibylline Cloud", value: "cloud", description: "Demeter sandboxes, one per session" },
      ...hosts.map((h) => ({ title: h.label, value: `${REX_CHOICE}${h.label}`, description: describeHost(h) })),
    ],
  });
  if (choice === undefined) return undefined;
  return choice === "cloud" ? null : choice.slice(REX_CHOICE.length);
}

const describeHost = (host: RexHost): string => (host.endpoint !== undefined ? `Rex host · ${host.endpoint}` : "Rex host");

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
  if (parsed.rexHost !== undefined) {
    const host = await findNamedHost(context, parsed.rexHost);
    if (host !== undefined) await sendToRexHost(context, parsed, host, cb);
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
        message: `${snap.branch} (${snap.head_sha.slice(0, 8)}) · ${snap.dirty_count} dirty · lease=${lease?.state ?? "local_active"} · ${handedCount} handed off`,
        variant: "info",
        duration: 6000,
      });
    } catch (err) {
      const e = extractRpcError(err);
      context.ui.toast.show({ title: `Teleport [${e.code}]`, message: e.message, variant: "error" });
    }
    return;
  }

  const listing = loadRexHosts(context);
  let snap: SessionsSnapshot | null = null;
  try {
    snap = (await rpc.sessions(sessionId !== undefined ? { current_session_id: sessionId } : {}, callOpts)) as SessionsSnapshot;
    cb.syncLeases(snap.leases);
  } catch {
    snap = null;
  }
  const currentLease = sessionId !== undefined ? snap?.leases.sessions[sessionId] : undefined;
  const isHandedOff = currentLease?.state === "handed_off";
  const attachTo = rexHostOf(currentLease?.remote?.url);
  const hosts = (await listing).hosts.filter((h) => h.problem === undefined);
  const preferClean = (snap?.detached ?? false) || (snap?.dirty_count ?? 0) >= 10;
  const activeOtherCount = (snap?.sessions ?? []).filter((s) => s.active && !s.isCurrent).length;
  const subtitle = snap !== null ? `${snap.branch} · ${snap.dirty_count} dirty` : "Teleport";

  const choice = await context.ui.dialog.select<string>({
    title: `Teleport (${subtitle})`,
    options: [
      ...(isHandedOff
        ? [
            { title: attachTo !== null ? `Re-attach to session on ${attachTo}` : "Re-attach to Cloud session", value: "attach", description: currentLease.remote?.runId ?? currentLease.remote?.url ?? "Open attached terminal" },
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
      ...(isHandedOff
        ? []
        : hosts.map((h) => ({ title: `Push this session to ${h.label}`, value: `${REX_CHOICE}${h.label}`, description: describeHost(h) }))),
      {
        title: activeOtherCount > 0 ? `Offload active local sessions (${activeOtherCount} running)` : hosts.length > 0 ? "Offload local sessions…" : "Offload local sessions to Cloud…",
        value: "offload",
        description: hosts.length > 0 ? "Move parallel local sessions to Cloud or a Rex host in background" : "Move parallel local sessions to Cloud in background",
      },
      { title: "Status & leases", value: "status", description: "Inspect branch, dirty count, and where sessions are" },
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
  else if (choice.startsWith(REX_CHOICE)) {
    await sendToRexHost(context, { action: "push", ...NO_FLAGS }, choice.slice(REX_CHOICE.length), cb);
  } else if (choice === "offload") {
    const host = await chooseOffloadTarget(context, hosts);
    if (host === null) await dispatchTuiTeleport(context, "offload", cb);
    else if (host !== undefined) await sendToRexHost(context, { action: "offload", ...NO_FLAGS }, host, cb);
  }
  else if (choice === "status") await dispatchTuiTeleport(context, "status", cb);
  else if (choice === "login") await dispatchTuiTeleport(context, "login", cb);
}
