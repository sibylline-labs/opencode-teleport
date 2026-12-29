import { parseRunId, parseSessionId, TeleportError, toSafeErrorSummary } from "../core/index";
import {
  listOffloadableSessions,
  teleportOffload,
  teleportPull,
  teleportPush,
  type TeleportProgressEvent,
} from "../engine/index";
import { inspectRepo, readLeaseStore } from "../git/index";
import {
  listRexHosts,
  loginToCloud,
  normalizeCloudApiUrl,
  readCloudCredentialSummary,
  type RemoteTarget,
  type RexHost,
  type TransportKind,
} from "../transport/index";
import { resolvePluginLocalServer, type TeleportPluginOptions } from "./commands";

export interface HandlerRuntime {
  readonly directory: string;
  readonly options: TeleportPluginOptions;
  readonly defaultCloudApiUrl: string;
  readonly onProgress: (ev: TeleportProgressEvent) => void;
  readonly onLoginPrompt: (prompt: { readonly verification_uri: string; readonly user_code: string }) => void;
}

function asTransportKind(raw: unknown): TransportKind | undefined {
  return raw === "local" || raw === "rpc" || raw === "ssh" || raw === "cloud" ? raw : undefined;
}

function asString(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.length > 0 ? raw : undefined;
}

export async function handlePushRpc(rawInput: unknown, rt: HandlerRuntime): Promise<Record<string, unknown>> {
  const input = rawInput as Record<string, unknown>;
  const sessionId = parseSessionId(input["session_id"]);
  const localServer = resolvePluginLocalServer(rt.options);
  const remoteUrl = asString(input["remote_url"]) ?? rt.options.defaultRemoteUrl ?? process.env["TELEPORT_REMOTE_URL"];
  const remoteDir = asString(input["remote_dir"]) ?? rt.options.defaultRemoteDir ?? process.env["TELEPORT_REMOTE_DIR"];
  const sshHost = asString(input["ssh_host"]) ?? rt.options.defaultRemoteSsh ?? process.env["TELEPORT_SSH"];
  const cloudApiUrl = normalizeCloudApiUrl(asString(input["cloud_url"]) ?? rt.defaultCloudApiUrl);
  const explicitTransport = asTransportKind(input["transport"]);
  const invokedAs = asString(input["invoked_as"]);
  const hasByo =
    asString(input["remote_url"]) !== undefined ||
    asString(input["remote_dir"]) !== undefined ||
    asString(input["ssh_host"]) !== undefined ||
    (remoteUrl !== undefined && remoteDir !== undefined);
  const isCloud =
    explicitTransport === "cloud" ||
    asString(input["cloud_url"]) !== undefined ||
    rt.options.defaultTransport === "cloud" ||
    (invokedAs === "cloud" && !hasByo) ||
    (!hasByo && explicitTransport === undefined);
  const transport: TransportKind = isCloud
    ? "cloud"
    : (explicitTransport ?? rt.options.defaultTransport ?? (sshHost !== undefined ? "ssh" : "rpc"));
  const rexHost = asString(input["rex_host"]);
  if (rexHost === undefined && !isCloud && (remoteUrl === undefined || remoteDir === undefined)) {
    throw new TeleportError("config_missing", "Pass --remote <url> --remote-dir <path> or use /teleport cloud.");
  }
  const remotePassword = rt.options.defaultRemotePassword ?? process.env["TELEPORT_REMOTE_PASSWORD"];
  const remote: RemoteTarget =
    rexHost !== undefined
      ? { url: "", directory: asString(input["remote_dir"]) ?? "", transport: "rex", rexHost }
      : isCloud
        ? { url: cloudApiUrl, directory: "", transport: "cloud", cloudApiUrl }
        : {
            url: remoteUrl!,
            directory: remoteDir!,
            transport,
            ...(remotePassword !== undefined ? { password: remotePassword } : {}),
            ...(sshHost !== undefined ? { sshHost } : {}),
          };
  const res = await teleportPush({
    sessionId,
    localDir: rt.directory,
    localServer,
    remote,
    clean: input["clean"] === true,
    resume: input["resume"] !== false,
    force: input["force"] === true,
    ...(rt.options.maxUntrackedBytes !== undefined
      ? { limits: { maxUntrackedTotalBytes: rt.options.maxUntrackedBytes } }
      : {}),
    onProgress: rt.onProgress,
  });
  return {
    session_id: res.sessionId,
    ...(res.runId !== undefined ? { run_id: res.runId } : {}),
    lease_id: res.leaseId,
    branch: res.branch,
    head_sha: res.headSha,
    remote_url: res.remoteUrl,
    remote_directory: res.remoteDirectory,
    transport: res.transport,
    attach_command: [...res.attachCommand],
    ...(res.attachExpiresAt !== undefined ? { attach_expires_at: res.attachExpiresAt } : {}),
    resumed: res.resumed,
    clean: res.clean,
    ...(res.bus !== undefined ? { bus: res.bus } : {}),
  };
}

/** True when the session to pull is on a Rex host, which its lease names in full. */
async function isOnRexHost(directory: string, sessionId: string | undefined): Promise<boolean> {
  const leases = Object.values(readLeaseStore((await inspectRepo(directory)).gitDir).sessions);
  const away = leases.filter((l) => l.state === "handed_off" && (sessionId === undefined || l.session_id === sessionId));
  return away.length === 1 && away[0]?.remote?.transport === "rex";
}

export async function handlePullRpc(rawInput: unknown, rt: HandlerRuntime): Promise<Record<string, unknown>> {
  const input = rawInput as Record<string, unknown>;
  const localServer = resolvePluginLocalServer(rt.options);
  const sessionId = asString(input["session_id"]);
  const runId = asString(input["run_id"]);
  // The configured default remote is some other server, so it must not redirect a pull from a Rex host.
  const useDefaults = !(await isOnRexHost(rt.directory, sessionId));
  const remoteUrl =
    asString(input["remote_url"]) ?? (useDefaults ? (rt.options.defaultRemoteUrl ?? process.env["TELEPORT_REMOTE_URL"]) : undefined);
  const remoteDir =
    asString(input["remote_dir"]) ?? (useDefaults ? (rt.options.defaultRemoteDir ?? process.env["TELEPORT_REMOTE_DIR"]) : undefined);
  const sshHost = asString(input["ssh_host"]) ?? rt.options.defaultRemoteSsh ?? process.env["TELEPORT_SSH"];
  const explicitTransport = asTransportKind(input["transport"]);
  const cloudUrl = asString(input["cloud_url"]);
  const isCloud = explicitTransport === "cloud" || runId !== undefined || cloudUrl !== undefined;
  const cloudApiUrl = normalizeCloudApiUrl(cloudUrl ?? rt.defaultCloudApiUrl);
  const remotePassword = rt.options.defaultRemotePassword ?? process.env["TELEPORT_REMOTE_PASSWORD"];
  const res = await teleportPull({
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(runId !== undefined ? { runId } : {}),
    localDir: rt.directory,
    localServer,
    ...(isCloud
      ? {
          remote: {
            url: cloudApiUrl,
            directory: "",
            transport: "cloud" as const,
            cloudApiUrl,
            ...(runId !== undefined ? { runId: parseRunId(runId, "run_id") } : {}),
          },
        }
      : remoteUrl !== undefined || remoteDir !== undefined
        ? {
            remote: {
              ...(remoteUrl !== undefined ? { url: remoteUrl } : {}),
              ...(remoteDir !== undefined ? { directory: remoteDir } : {}),
              transport: explicitTransport ?? rt.options.defaultTransport ?? (sshHost !== undefined ? "ssh" : "rpc"),
              ...(remotePassword !== undefined ? { password: remotePassword } : {}),
              ...(sshHost !== undefined ? { sshHost } : {}),
            },
          }
        : {}),
    clean: input["clean"] === true,
    resume: input["resume"] !== false,
    force: input["force"] === true,
    ...(rt.options.maxUntrackedBytes !== undefined
      ? { limits: { maxUntrackedTotalBytes: rt.options.maxUntrackedBytes } }
      : {}),
    onProgress: rt.onProgress,
  });
  return {
    session_id: res.sessionId,
    ...(res.runId !== undefined ? { run_id: res.runId } : {}),
    lease_id: res.leaseId,
    branch: res.branch,
    head_sha: res.headSha,
    message_count: res.messageCount,
    clean: res.clean,
    resumed: res.resumed,
    ...(res.modelRemap !== undefined ? { model_remap: res.modelRemap } : {}),
    ...(res.modelWarning !== undefined ? { model_warning: res.modelWarning } : {}),
    ...(res.bus !== undefined ? { bus: res.bus } : {}),
  };
}

export async function handleRexHostsRpc(): Promise<{ readonly hosts: readonly RexHost[]; readonly error?: string }> {
  try {
    return { hosts: await listRexHosts() };
  } catch (err) {
    return { hosts: [], error: toSafeErrorSummary(err).message };
  }
}

export async function handleSessionsRpc(rawInput: unknown, rt: HandlerRuntime): Promise<Record<string, unknown>> {
  const input = rawInput as Record<string, unknown>;
  const currentSessionId = asString(input["current_session_id"]);
  const info = await inspectRepo(rt.directory);
  const dirtyCount = info.porcelainStatus.split("\n").filter((line) => line.trim().length > 0).length;
  const leases = readLeaseStore(info.gitDir);
  const cred = readCloudCredentialSummary(rt.defaultCloudApiUrl);
  let sessions: unknown[] = [];
  try {
    const localServer = resolvePluginLocalServer(rt.options);
    sessions = await listOffloadableSessions({
      localServer,
      localDir: info.worktreeRoot,
      ...(currentSessionId !== undefined ? { currentSessionId } : {}),
    });
  } catch {
    sessions = [];
  }
  return {
    directory: info.worktreeRoot,
    branch: info.branch,
    head_sha: info.headSha,
    dirty_count: dirtyCount,
    detached: info.branch === "HEAD",
    cloud_authenticated: cred !== null,
    cloud_api_url: rt.defaultCloudApiUrl,
    leases,
    sessions,
  };
}

export async function handleOffloadRpc(rawInput: unknown, rt: HandlerRuntime): Promise<Record<string, unknown>> {
  const input = rawInput as Record<string, unknown>;
  const rawIds = Array.isArray(input["session_ids"])
    ? input["session_ids"].filter((v): v is string => typeof v === "string")
    : [];
  const localServer = resolvePluginLocalServer(rt.options);
  const cloudApiUrl = normalizeCloudApiUrl(asString(input["cloud_url"]) ?? rt.defaultCloudApiUrl);
  const rexHost = asString(input["rex_host"]);
  const out = await teleportOffload({
    sessionIds: rawIds,
    localDir: rt.directory,
    localServer,
    cloudApiUrl,
    ...(rexHost !== undefined ? { rex: { host: rexHost, directory: asString(input["remote_dir"]) ?? "" } } : {}),
    clean: input["clean"] === true,
    resume: input["resume"] !== false,
    force: input["force"] === true,
    ...(rt.options.maxUntrackedBytes !== undefined
      ? { limits: { maxUntrackedTotalBytes: rt.options.maxUntrackedBytes } }
      : {}),
    onProgress: rt.onProgress,
  });
  return {
    succeeded: out.succeeded.map((r) => ({
      session_id: r.sessionId,
      ...(r.runId !== undefined ? { run_id: r.runId } : {}),
      remote_url: r.remoteUrl,
      resumed: r.resumed,
      clean: r.clean,
    })),
    failed: out.failed.map((f) => ({ session_id: f.sessionId, code: f.code, message: f.message })),
  };
}

export async function handleLoginRpc(rawInput: unknown, rt: HandlerRuntime): Promise<Record<string, unknown>> {
  const input = rawInput as Record<string, unknown>;
  const apiUrl = normalizeCloudApiUrl(asString(input["cloud_url"]) ?? rt.defaultCloudApiUrl);
  const deviceName = asString(input["device_name"]);
  const summary = await loginToCloud({
    apiUrl,
    ...(deviceName !== undefined ? { deviceName } : {}),
    openBrowser: true,
    onPrompt: (prompt) => {
      rt.onLoginPrompt({
        verification_uri: prompt.verificationUriComplete ?? prompt.verificationUri,
        user_code: prompt.userCode,
      });
    },
  });
  return {
    api_url: summary.apiUrl,
    ...(summary.name !== undefined ? { name: summary.name } : {}),
    ...(summary.expiresAt !== undefined ? { expires_at: summary.expiresAt } : {}),
  };
}
