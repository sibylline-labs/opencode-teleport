import type {
  CommitSha,
  LeaseId,
  LeaseStoreDocument,
  RunId,
  SessionId,
  TeleportBundleV1,
  TeleportLimits,
} from "../core/index";

export type TransportKind = "local" | "rpc" | "ssh" | "rex" | "cloud";

export interface RemoteTarget {
  readonly url: string;
  readonly directory: string;
  readonly password?: string;
  readonly username?: string;
  readonly transport: TransportKind;
  readonly sshHost?: string;
  readonly rexHost?: string;
  readonly runId?: RunId;
  readonly cloudApiUrl?: string;
  readonly cloudToken?: string;
}

export interface PushBundleOptions {
  readonly force?: boolean;
  readonly limits?: Partial<TeleportLimits>;
  readonly onStatus?: (status: string, runId?: RunId) => void;
}

export interface PushReadiness {
  readonly force?: boolean;
  /** Remote releases whose files a pull has restored on this machine. */
  readonly returned: ReadonlySet<LeaseId>;
}

export interface PullBundleOptions {
  readonly baseSha?: CommitSha;
  readonly limits?: Partial<TeleportLimits>;
  readonly runId?: RunId;
  readonly onStatus?: (status: string, runId?: RunId) => void;
}

export interface PushBundleResult {
  readonly sessionId: SessionId;
  readonly runId?: RunId;
  readonly remoteUrl: string;
  readonly remoteDirectory: string;
  readonly cloudApiUrl?: string;
  readonly headSha: CommitSha;
  readonly leaseId: LeaseId;
  readonly transport: TransportKind;
  readonly attachCommand: readonly string[];
  readonly attachPassword?: string;
  readonly attachExpiresAt?: string;
}

export interface RemoteStatusResult {
  readonly url: string;
  readonly directory: string;
  readonly branch: string;
  readonly headSha: CommitSha;
  readonly dirtyCount: number;
  /** Identifies the exact commit and uncommitted files; absent when the plugin there is too old to report it. */
  readonly fingerprint?: string;
  readonly leases: LeaseStoreDocument;
}

export interface TeleportTransport {
  readonly kind: TransportKind;
  pushBundle(bundle: TeleportBundleV1, options?: PushBundleOptions): Promise<PushBundleResult>;
  pullBundle(sessionId: SessionId, options?: PullBundleOptions): Promise<TeleportBundleV1>;
  remoteStatus(): Promise<RemoteStatusResult>;
  /** Throws when the remote cannot take a session. A push calls it before it interrupts the local one. */
  assertReady?(options: PushReadiness): Promise<void>;
  /** Present when the pushed `remoteUrl` is not reachable by itself, so a prompt has to go through the transport. */
  sendPrompt?(sessionId: SessionId, text: string, directory?: string): Promise<void>;
}
