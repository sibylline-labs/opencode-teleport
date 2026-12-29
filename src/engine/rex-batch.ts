import { isTeleportError, type SessionId, type TeleportError } from "../core/index";
import { execGit } from "../git/index";
import type { OpenCodeServerClient } from "../opencode/index";
import { createTransport, type PushReadiness, type RemoteTarget, type TeleportTransport } from "../transport/index";

export interface RexBatchTarget {
  readonly host: string;
  /** The repository on that host. Every session of the batch works in it, as they do here. */
  readonly directory: string;
}

export interface RexBatch {
  readonly remote: RemoteTarget;
  /** Pushes like the rex transport, but keeps each resume prompt until `resume`. */
  readonly transport: TeleportTransport;
  /** Sends the kept prompts and returns the sessions that took theirs. */
  resume(): Promise<ReadonlySet<SessionId>>;
}

/** True when Ctrl-C or SIGTERM ended a Rex call, so nothing further may start. */
export function wasStopped(err: unknown): err is TeleportError {
  return isTeleportError(err) && (err.code === "interrupted" || err.code === "terminated");
}

/**
 * Checks the host once for the whole batch. Each push resets the shared remote directory, so a session that resumed
 * before the last push would lose its edits: they all wait for `resume`.
 */
export async function openRexBatch(target: RexBatchTarget, readiness: PushReadiness): Promise<RexBatch> {
  const remote: RemoteTarget = { url: "", directory: target.directory, transport: "rex", rexHost: target.host };
  const rex = createTransport(remote);
  await rex.assertReady?.(readiness);
  const waiting: Array<{ readonly sessionId: SessionId; readonly send: () => Promise<void> }> = [];
  return {
    remote,
    transport: {
      kind: rex.kind,
      pushBundle: (bundle, opts) => rex.pushBundle(bundle, opts),
      pullBundle: (sessionId, opts) => rex.pullBundle(sessionId, opts),
      remoteStatus: () => rex.remoteStatus(),
      sendPrompt: async (sessionId, text, directory) => {
        waiting.push({ sessionId, send: async () => rex.sendPrompt?.(sessionId, text, directory) });
      },
    },
    resume: async () => {
      const resumed = new Set<SessionId>();
      for (const { sessionId, send } of waiting) {
        try {
          await send();
          resumed.add(sessionId);
        } catch (err) {
          if (wasStopped(err)) throw err;
        }
      }
      return resumed;
    },
  };
}

/** Which of these sessions work outside this worktree, by directory. A push would send this worktree's files with them. */
export async function sessionsElsewhere(
  client: OpenCodeServerClient,
  localDir: string,
  sessionIds: readonly SessionId[],
): Promise<ReadonlyMap<SessionId, string>> {
  const rootOf = async (cwd: string): Promise<string> =>
    (await execGit(["rev-parse", "--show-toplevel"], { cwd })).stdout.trim();
  const here = await rootOf(localDir);
  const elsewhere = new Map<SessionId, string>();
  for (const { id, directory } of await client.listSessions(200)) {
    if (directory === null || !sessionIds.includes(id)) continue;
    if ((await rootOf(directory).catch(() => null)) !== here) elsewhere.set(id, directory);
  }
  return elsewhere;
}
