import {
  TeleportError,
  type LeaseRemoteRef,
  type RunId,
  type SessionLeaseRecord,
} from "../core/index";
import { readLeaseStore } from "../git/index";
import {
  CloudTransport,
  createTransport,
  DEFAULT_CLOUD_API_URL,
  type CloudTransportOptions,
  type RemoteTarget,
  type TeleportTransport,
} from "../transport/index";

export function resolvePullTarget(
  explicit: Partial<RemoteTarget> | undefined,
  leaseRemote: LeaseRemoteRef | null,
): RemoteTarget {
  const rexHost = explicit?.rexHost ?? leaseRemote?.rexHost;
  const transport =
    explicit?.transport ??
    leaseRemote?.transport ??
    (rexHost !== undefined ? "rex" : explicit?.sshHost ? "ssh" : "local");

  if (transport === "cloud") {
    const cloudApiUrl = explicit?.cloudApiUrl ?? leaseRemote?.cloudApiUrl ?? explicit?.url ?? DEFAULT_CLOUD_API_URL;
    const runId = explicit?.runId ?? leaseRemote?.runId;
    return {
      url: leaseRemote?.url ?? cloudApiUrl,
      directory: "",
      transport: "cloud",
      cloudApiUrl,
      ...(runId !== undefined ? { runId } : {}),
      ...(explicit?.cloudToken !== undefined ? { cloudToken: explicit.cloudToken } : {}),
    };
  }

  if (transport === "rex") {
    if (rexHost === undefined || rexHost.trim().length === 0) {
      throw new TeleportError(
        "config_missing",
        "Rex pull requires --rex-host <label> (or push with --rex-host first to store it in the lease).",
      );
    }
    const directory = explicit?.directory ?? leaseRemote?.directory ?? "";
    return {
      url: "",
      directory,
      transport: "rex",
      rexHost,
      ...(explicit?.password !== undefined ? { password: explicit.password } : {}),
    };
  }

  const url = explicit?.url ?? leaseRemote?.url;
  const directory = explicit?.directory ?? leaseRemote?.directory;
  const sshHost = explicit?.sshHost ?? leaseRemote?.sshHost;
  if (url === undefined || directory === undefined) {
    throw new TeleportError(
      "config_missing",
      "Cannot determine remote target for pull. Pass --remote and --remote-dir (or push this session first).",
    );
  }
  return {
    url,
    directory,
    transport,
    ...(explicit?.password !== undefined ? { password: explicit.password } : {}),
    ...(explicit?.username !== undefined ? { username: explicit.username } : {}),
    ...(sshHost !== undefined ? { sshHost } : {}),
  };
}

export function resolveUniqueHandedOffLease(gitDir: string): SessionLeaseRecord {
  const handedOff = Object.values(readLeaseStore(gitDir).sessions).filter((rec) => rec.state === "handed_off");
  if (handedOff.length === 1) return handedOff[0]!;
  if (handedOff.length === 0) {
    throw new TeleportError(
      "lease_not_handed_off",
      "No handed-off session found in .git/teleport-leases.json. Pass --session <ses_id> or a cloud <runId>.",
    );
  }
  const candidates = handedOff.map((rec) => rec.session_id).join(", ");
  throw new TeleportError(
    "invalid_arguments",
    `Multiple handed-off sessions exist (${candidates}). Specify --session <ses_id> or a cloud <runId>.`,
  );
}

export function findLeaseByRunId(gitDir: string, runId: RunId): SessionLeaseRecord | undefined {
  return Object.values(readLeaseStore(gitDir).sessions).find((rec) => rec.remote?.runId === runId);
}

export function buildPullTransport(
  target: RemoteTarget,
  explicit: TeleportTransport | undefined,
  cloudOptions: Omit<CloudTransportOptions, "apiUrl" | "runId"> | undefined,
): TeleportTransport {
  if (explicit !== undefined) return explicit;
  if (target.transport === "cloud" && cloudOptions !== undefined) {
    return new CloudTransport({
      ...cloudOptions,
      apiUrl: target.cloudApiUrl ?? target.url,
      ...(target.runId !== undefined ? { runId: target.runId } : {}),
    });
  }
  return createTransport(target);
}
