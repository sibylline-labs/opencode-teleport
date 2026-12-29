import { isTeleportError, TeleportError, type SessionId, type TeleportBundleV1 } from "../core/index";
import { OpenCodeServerClient } from "../opencode/index";
import { ByoRpcTransport } from "./byo-rpc";
import { withRexServer } from "./rex-tunnel";
import type {
  PullBundleOptions,
  PushBundleOptions,
  PushBundleResult,
  PushReadiness,
  RemoteStatusResult,
  RemoteTarget,
  TeleportTransport,
} from "./types";

/** Names a Rex host in a lease and in output. The tunnel's own URL is dead once the command ends. */
export function rexHostUrl(host: string): string {
  return `rex://${encodeURIComponent(host)}`;
}

/** The command that opens a new tunnel to a session pushed over Rex. */
export function rexAttachCommand(sessionId: SessionId): string[] {
  return ["teleport", "attach", "--session", sessionId];
}

/** Plugin RPC over a `rex forward` tunnel that lasts for one call. */
export class ByoRexTransport implements TeleportTransport {
  readonly kind = "rex" as const;
  private readonly host: string;
  private readonly directory: string;

  constructor(target: RemoteTarget) {
    const host = target.rexHost?.trim() ?? "";
    if (host.length === 0) {
      throw new TeleportError("config_missing", "Rex transport requires --rex-host <label>.");
    }
    if (target.directory.trim().length === 0) {
      throw new TeleportError("config_missing", "Rex transport requires --remote-dir <path>.");
    }
    this.host = host;
    this.directory = target.directory;
  }

  private withClient<T>(fn: (rpc: ByoRpcTransport, client: OpenCodeServerClient) => Promise<T>): Promise<T> {
    return withRexServer(this.host, (server) => {
      const client = new OpenCodeServerClient(server);
      return fn(new ByoRpcTransport({ url: server.url, directory: this.directory, transport: "rpc" }, client), client);
    });
  }

  /**
   * A push resets the remote directory to the incoming workspace, so it must hold no other session's work and no
   * uncommitted edits, except exactly those that a pull has already restored on this machine.
   */
  async assertReady(options: PushReadiness): Promise<void> {
    const where = `'${this.directory}' on Rex host '${this.host}'`;
    const status = await this.remoteStatus().catch((err: unknown) => {
      if (!isTeleportError(err) || err.details?.statusCode === undefined) throw err;
      throw new TeleportError(err.code, `${where} cannot take a session: ${err.message.replace(/\.?$/, ".")} Check --remote-dir. Nothing was sent.`, err.details);
    });
    if (options.force === true) return;
    const leases = Object.values(status.leases.sessions);
    const active = leases.find((l) => l.state === "remote_active");
    if (active !== undefined) {
      throw new TeleportError(
        "lease_conflict",
        `Session ${active.session_id} is already working in ${where}, and a push would reset its files. Pull it back first, use another --remote-dir, or pass --force. Nothing was sent.`,
        { sessionId: active.session_id },
      );
    }
    if (status.dirtyCount === 0) return;
    const released = leases.filter((l) => l.state === "released" && l.lease_id !== null && options.returned.has(l.lease_id));
    if (status.fingerprint === undefined || !released.some((l) => l.handoff_fingerprint === status.fingerprint)) {
      const old = status.fingerprint === undefined ? " Update the plugin there to have pulled-back files recognised." : "";
      throw new TeleportError(
        "workspace_diverged",
        `${where} has ${status.dirtyCount} uncommitted change(s) that a push would delete. Commit or stash them there, or pass --force. Nothing was sent.${old}`,
      );
    }
  }

  async pushBundle(bundle: TeleportBundleV1, options?: PushBundleOptions): Promise<PushBundleResult> {
    const pushed = await this.withClient((rpc) => rpc.pushBundle(bundle, options));
    return {
      ...pushed,
      remoteUrl: rexHostUrl(this.host),
      transport: "rex",
      attachCommand: rexAttachCommand(pushed.sessionId),
    };
  }

  pullBundle(sessionId: SessionId, options?: PullBundleOptions): Promise<TeleportBundleV1> {
    return this.withClient((rpc) => rpc.pullBundle(sessionId, options));
  }

  async remoteStatus(): Promise<RemoteStatusResult> {
    const status = await this.withClient((rpc) => rpc.remoteStatus());
    return { ...status, url: rexHostUrl(this.host) };
  }

  sendPrompt(sessionId: SessionId, text: string, directory?: string): Promise<void> {
    return this.withClient((_rpc, client) => client.sendPrompt(sessionId, text, directory));
  }
}
