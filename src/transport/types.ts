import type {
  CommitSha,
  LeaseId,
  LeaseStoreDocument,
  SessionId,
  TeleportBundleV1,
  TeleportLimits,
} from "../core/index";

export type TransportKind = "local" | "rpc" | "ssh";

export interface RemoteTarget {
  readonly url: string;
  readonly directory: string;
  readonly password?: string;
  readonly username?: string;
  readonly transport: TransportKind;
  readonly sshHost?: string;
}

export interface PushBundleOptions {
  readonly force?: boolean;
  readonly limits?: Partial<TeleportLimits>;
}

export interface PullBundleOptions {
  readonly baseSha?: CommitSha;
  readonly limits?: Partial<TeleportLimits>;
}

export interface PushBundleResult {
  readonly sessionId: SessionId;
  readonly remoteUrl: string;
  readonly remoteDirectory: string;
  readonly headSha: CommitSha;
  readonly leaseId: LeaseId;
  readonly transport: TransportKind;
  readonly attachCommand: readonly string[];
}

export interface RemoteStatusResult {
  readonly url: string;
  readonly directory: string;
  readonly branch: string;
  readonly headSha: CommitSha;
  readonly dirtyCount: number;
  readonly leases: LeaseStoreDocument;
}

export interface TeleportTransport {
  readonly kind: TransportKind;
  pushBundle(bundle: TeleportBundleV1, options?: PushBundleOptions): Promise<PushBundleResult>;
  pullBundle(sessionId: SessionId, options?: PullBundleOptions): Promise<TeleportBundleV1>;
  remoteStatus(): Promise<RemoteStatusResult>;
}
