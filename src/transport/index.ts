import { ByoLocalTransport } from "./byo-local";
import { ByoRpcTransport } from "./byo-rpc";
import { ByoSshTransport } from "./byo-ssh";
import type { RemoteTarget, TeleportTransport } from "./types";

export function createTransport(target: RemoteTarget): TeleportTransport {
  switch (target.transport) {
    case "local":
      return new ByoLocalTransport(target);
    case "rpc":
      return new ByoRpcTransport(target);
    case "ssh":
      return new ByoSshTransport(target);
  }
}

export { ByoLocalTransport } from "./byo-local";
export { ByoRpcTransport, TELEPORT_RPC_ID } from "./byo-rpc";
export { ByoSshTransport } from "./byo-ssh";
export type {
  PullBundleOptions,
  PushBundleOptions,
  PushBundleResult,
  RemoteStatusResult,
  RemoteTarget,
  TeleportTransport,
  TransportKind,
} from "./types";
