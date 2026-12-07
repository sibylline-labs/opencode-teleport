import type { CommitSha, LeaseStoreDocument, SessionLeaseRecord } from "../core/index";
import { inspectRepo, readLeaseStore } from "../git/index";

export interface TeleportStatusResult {
  readonly worktreeRoot: string;
  readonly gitDir: string;
  readonly branch: string;
  readonly headSha: CommitSha;
  readonly baseSha: CommitSha;
  readonly dirtyCount: number;
  readonly porcelainStatus: string;
  readonly leases: LeaseStoreDocument;
  readonly sessionLease?: SessionLeaseRecord;
}

export async function teleportStatus(options: {
  readonly localDir: string;
  readonly sessionId?: string;
}): Promise<TeleportStatusResult> {
  const info = await inspectRepo(options.localDir);
  const leases = readLeaseStore(info.gitDir);
  const dirtyCount = info.porcelainStatus
    .split("\n")
    .filter((line) => line.trim().length > 0).length;
  const sessionLease = options.sessionId !== undefined ? leases.sessions[options.sessionId] : undefined;

  return {
    worktreeRoot: info.worktreeRoot,
    gitDir: info.gitDir,
    branch: info.branch,
    headSha: info.headSha,
    baseSha: info.baseSha,
    dirtyCount,
    porcelainStatus: info.porcelainStatus,
    leases,
    ...(sessionLease !== undefined ? { sessionLease } : {}),
  };
}
