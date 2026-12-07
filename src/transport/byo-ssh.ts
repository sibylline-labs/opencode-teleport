import {
  parseCommitSha,
  parseTeleportBundle,
  TeleportError,
  TELEPORT_BUNDLE_VERSION,
  type LeaseStoreDocument,
  type SessionId,
  type TeleportBundleV1,
} from "../core/index";
import { buildAttachCommand, OpenCodeServerClient } from "../opencode/index";
import type {
  PullBundleOptions,
  PushBundleOptions,
  PushBundleResult,
  RemoteStatusResult,
  RemoteTarget,
  TeleportTransport,
} from "./types";

function shellQuote(arg: string): string {
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

async function execSsh(
  sshHost: string,
  remoteCommand: string,
  stdin?: string,
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  const proc = Bun.spawn(["ssh", "-o", "BatchMode=yes", sshHost, remoteCommand], {
    stdin: stdin !== undefined ? Buffer.from(stdin, "utf8") : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new TeleportError("transport_error", `SSH command on ${sshHost} failed: ${stderr.trim() || exitCode}`);
  }
  return { stdout, stderr };
}

export class ByoSshTransport implements TeleportTransport {
  readonly kind = "ssh" as const;
  private readonly target: RemoteTarget;
  private readonly sshHost: string;
  private readonly client: OpenCodeServerClient;

  constructor(target: RemoteTarget, client?: OpenCodeServerClient) {
    if (target.sshHost === undefined || target.sshHost.trim().length === 0) {
      throw new TeleportError("config_missing", "SSH transport requires --ssh <user@host>.");
    }
    this.target = target;
    this.sshHost = target.sshHost;
    this.client =
      client ??
      new OpenCodeServerClient({
        url: target.url,
        ...(target.password !== undefined ? { password: target.password } : {}),
        ...(target.username !== undefined ? { username: target.username } : {}),
      });
  }

  async pushBundle(bundle: TeleportBundleV1, options?: PushBundleOptions): Promise<PushBundleResult> {
    const validated = parseTeleportBundle(bundle, options?.limits);
    const sessionId = validated.session.info.id;
    const remoteDir = shellQuote(this.target.directory);
    const forceFlag = options?.force ? " --force" : "";

    // Pipe bundle JSON over stdin into remote teleport helper (requires teleport or bunx @sibylline-labs/opencode-teleport on remote)
    const cmd = `teleport _remote-receive --dir ${remoteDir}${forceFlag}`;
    await execSsh(this.sshHost, cmd, JSON.stringify(validated));

    await this.client.importSession(validated.session, this.target.directory, { replaceExisting: true });

    return {
      sessionId,
      remoteUrl: this.client.baseUrl,
      remoteDirectory: this.target.directory,
      headSha: validated.repo.head_sha,
      leaseId: validated.lease.lease_id,
      transport: "ssh",
      attachCommand: buildAttachCommand({
        serverUrl: this.client.baseUrl,
        sessionId,
        directory: this.target.directory,
      }),
    };
  }

  async pullBundle(sessionId: SessionId, options?: PullBundleOptions): Promise<TeleportBundleV1> {
    await this.client.quiesce(sessionId, this.target.directory);
    const session = await this.client.exportSession(sessionId, this.target.directory);

    const remoteDir = shellQuote(this.target.directory);
    const baseFlag = options?.baseSha !== undefined ? ` --base-sha ${shellQuote(options.baseSha)}` : "";
    const cmd = `teleport _remote-export --dir ${remoteDir} --session ${shellQuote(sessionId)}${baseFlag}`;
    const { stdout } = await execSsh(this.sshHost, cmd);

    let raw: unknown;
    try {
      raw = JSON.parse(stdout);
    } catch {
      throw new TeleportError("transport_error", "SSH remote export returned invalid JSON.");
    }
    if (typeof raw !== "object" || raw === null) {
      throw new TeleportError("transport_error", "SSH remote export returned non-object payload.");
    }
    const obj = raw as Record<string, unknown>;
    return parseTeleportBundle(
      {
        version: TELEPORT_BUNDLE_VERSION,
        repo: obj["repo"],
        git_bundle: obj["git_bundle"],
        worktree_patch: obj["worktree_patch"],
        ...(obj["staged_patch"] !== undefined ? { staged_patch: obj["staged_patch"] } : {}),
        ...(obj["unstaged_patch"] !== undefined ? { unstaged_patch: obj["unstaged_patch"] } : {}),
        untracked_archive: obj["untracked_archive"],
        session,
        lease: obj["lease"],
      },
      options?.limits,
    );
  }

  async remoteStatus(): Promise<RemoteStatusResult> {
    const cmd = `teleport status --dir ${shellQuote(this.target.directory)} --json`;
    const { stdout } = await execSsh(this.sshHost, cmd);
    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      throw new TeleportError("transport_error", "SSH remote status returned invalid JSON.");
    }
    if (typeof parsed !== "object" || parsed === null) {
      throw new TeleportError("transport_error", "SSH remote status returned unexpected shape.");
    }
    const obj = parsed as Record<string, unknown>;
    return {
      url: this.client.baseUrl,
      directory: String(obj["worktreeRoot"] ?? this.target.directory),
      branch: String(obj["branch"] ?? ""),
      headSha: parseCommitSha(obj["headSha"], "ssh.status.headSha"),
      dirtyCount: typeof obj["dirtyCount"] === "number" ? obj["dirtyCount"] : 0,
      leases: (obj["leases"] as LeaseStoreDocument | undefined) ?? { version: 1, sessions: {} },
    };
  }
}
