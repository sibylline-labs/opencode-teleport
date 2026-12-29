import type { SessionId } from "../core/index";
import type { runAttach } from "../opencode/index";
import { withRexServer } from "../transport/index";

export interface AttachTarget {
  readonly sessionId: SessionId;
  readonly remoteUrl: string;
  readonly remoteDirectory: string;
  readonly rexHost?: string;
  readonly password?: string;
}

/** Opens the remote session with `run`, through a Rex tunnel held open until it exits when the target is a Rex host. */
export function attachTo(target: AttachTarget, run: typeof runAttach): Promise<number> {
  const attach = (serverUrl: string, password: string | undefined): Promise<number> =>
    run({
      serverUrl,
      sessionId: target.sessionId,
      ...(target.remoteDirectory.length > 0 ? { directory: target.remoteDirectory } : {}),
      ...(password !== undefined ? { password } : {}),
    });
  return target.rexHost !== undefined
    ? withRexServer(target.rexHost, (server) => attach(server.url, server.password))
    : attach(target.remoteUrl, target.password);
}
