import { ByoLocalTransport } from "./byo-local";
import { ByoRpcTransport } from "./byo-rpc";
import { ByoRexTransport } from "./byo-rex";
import { ByoSshTransport } from "./byo-ssh";
import { CloudTransport } from "./cloud-transport";
import type { RemoteTarget, TeleportTransport } from "./types";

export function createTransport(target: RemoteTarget): TeleportTransport {
  switch (target.transport) {
    case "local":
      return new ByoLocalTransport(target);
    case "rpc":
      return new ByoRpcTransport(target);
    case "ssh":
      return new ByoSshTransport(target);
    case "rex":
      return new ByoRexTransport(target);
    case "cloud":
      return CloudTransport.fromTarget(target);
  }
}

export { ByoLocalTransport } from "./byo-local";
export {
  ByoRpcTransport,
  DEFAULT_RPC_WARMUP_DELAYS_MS,
  TELEPORT_RPC_ID,
  type ByoRpcTransportOptions,
} from "./byo-rpc";
export { ByoRexTransport, rexAttachCommand, rexHostUrl } from "./byo-rex";
export { findRex } from "./rex-cli";
export { listRexHosts, type RexHost } from "./rex-hosts";
export { withRexServer, type RexServer } from "./rex-tunnel";
export { ByoSshTransport } from "./byo-ssh";
export {
  DEVICE_CODE_GRANT_TYPE,
  loginToCloud,
  pollDeviceToken,
  startDeviceAuthorization,
  type CloudFetch,
  type CloudLoginOptions,
  type DeviceAuthorization,
  type DeviceLoginPrompt,
} from "./cloud-auth";
export {
  buildBearerHeaders,
  DEFAULT_CLOUD_API_URL,
  deleteCloudCredential,
  normalizeCloudApiUrl,
  readCloudCredentialSummary,
  resolveCloudToken,
  resolveCredentialsPath,
  saveCloudCredential,
  type CloudCredentialRecord,
  type CloudCredentialSummary,
} from "./cloud-credentials";
export {
  assertCloudGithubRemote,
  githubRepoOf,
  type CloudAttachReply,
  type CloudRunSummary,
} from "./cloud-protocol";
export { CloudTransport, type CloudTransportOptions } from "./cloud-transport";
export type {
  PullBundleOptions,
  PushBundleOptions,
  PushBundleResult,
  PushReadiness,
  RemoteStatusResult,
  RemoteTarget,
  TeleportTransport,
  TransportKind,
} from "./types";
