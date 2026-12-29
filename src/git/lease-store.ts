import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import {
  createEmptyLeaseStore,
  LEASE_STORE_VERSION,
  TeleportError,
  type LeaseId,
  type LeaseStoreDocument,
  type SessionLeaseRecord,
} from "../core/index";

const LEASE_FILENAME = "teleport-leases.json";
const LOCK_FILENAME = "teleport-leases.lock";
const LOCK_RETRY_MS = 25;
const LOCK_TIMEOUT_MS = 3000;
const STALE_LOCK_AGE_MS = 30_000;

export function leaseFilePath(gitDir: string): string {
  return join(gitDir, LEASE_FILENAME);
}

function lockFilePath(gitDir: string): string {
  return join(gitDir, LOCK_FILENAME);
}

function parseLeaseDocument(raw: string, filePath: string): LeaseStoreDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new TeleportError("git_error", `Corrupt lease store JSON at ${filePath}.`, { path: filePath });
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    (parsed as Record<string, unknown>)["version"] !== LEASE_STORE_VERSION ||
    typeof (parsed as Record<string, unknown>)["sessions"] !== "object" ||
    (parsed as Record<string, unknown>)["sessions"] === null
  ) {
    throw new TeleportError("git_error", `Unsupported or malformed lease store format at ${filePath}.`, {
      path: filePath,
    });
  }
  return parsed as LeaseStoreDocument;
}

export function readLeaseStore(gitDir: string): LeaseStoreDocument {
  const path = leaseFilePath(gitDir);
  if (!existsSync(path)) return createEmptyLeaseStore();
  return parseLeaseDocument(readFileSync(path, "utf8"), path);
}

export function readSessionLease(gitDir: string, sessionId: string): SessionLeaseRecord | undefined {
  return readLeaseStore(gitDir).sessions[sessionId];
}

/** Remote releases whose files a pull has restored in this repository. */
export function returnedLeaseIds(gitDir: string): ReadonlySet<LeaseId> {
  return new Set(Object.values(readLeaseStore(gitDir).sessions).flatMap((l) => l.returned_lease_id ?? []));
}

function writeLeaseStoreAtomic(gitDir: string, doc: LeaseStoreDocument): void {
  const target = leaseFilePath(gitDir);
  const tmpPath = join(gitDir, `${LEASE_FILENAME}.tmp.${process.pid}.${randomUUID()}`);
  const payload = JSON.stringify(doc, null, 2) + "\n";

  const fd = openSync(tmpPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  try {
    writeSync(fd, payload, undefined, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmpPath, target);
}

async function acquireLock(gitDir: string, staleLockAgeMs = STALE_LOCK_AGE_MS): Promise<() => void> {
  const lockPath = lockFilePath(gitDir);
  const deadline = Date.now() + LOCK_TIMEOUT_MS;

  while (true) {
    try {
      const fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), undefined, "utf8");
      } finally {
        closeSync(fd);
      }
      return () => {
        rmSync(lockPath, { force: true });
      };
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code !== "EEXIST") {
        throw new TeleportError("git_error", `Unable to acquire lease lock at ${lockPath}.`, { path: lockPath });
      }
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > staleLockAgeMs) {
          rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new TeleportError("lease_in_flight", "Timed out waiting for .git/teleport-leases.lock.");
      }
      await Bun.sleep(LOCK_RETRY_MS);
    }
  }
}

export async function mutateSessionLease<T>(
  gitDir: string,
  sessionId: string,
  mutator: (current: SessionLeaseRecord | undefined) => {
    readonly next: SessionLeaseRecord | undefined;
    readonly result: T;
  },
  options?: { readonly staleLockAgeMs?: number },
): Promise<T> {
  const release = await acquireLock(gitDir, options?.staleLockAgeMs);
  try {
    const doc = readLeaseStore(gitDir);
    const current = doc.sessions[sessionId];
    const { next, result } = mutator(current);
    const updatedSessions: Record<string, SessionLeaseRecord> = { ...doc.sessions };
    if (next === undefined) {
      delete updatedSessions[sessionId];
    } else {
      updatedSessions[sessionId] = next;
    }
    writeLeaseStoreAtomic(gitDir, { version: LEASE_STORE_VERSION, sessions: updatedSessions });
    return result;
  } finally {
    release();
  }
}
