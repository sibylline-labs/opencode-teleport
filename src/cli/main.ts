import { hostname } from "node:os";
import {
  acceptRemoteLease,
  generateLeaseId,
  isTeleportError,
  parseCommitSha,
  parseSessionId,
  parseTeleportBundle,
  releaseRemoteLease,
  TeleportError,
} from "../core/index";
import { teleportPull, teleportPush, teleportStatus } from "../engine/index";
import { captureWorkspace, inspectRepo, materializeWorkspace, mutateSessionLease } from "../git/index";
import { buildAttachCommand, runAttach } from "../opencode/index";
import type { RemoteTarget } from "../transport/index";
import { parseCliArgs } from "./args";
import { resolveLocalServerConfig, resolveMaxUntrackedBytes, resolveRemoteTarget } from "./config";
import {
  CLI_HELP_TEXT,
  CLI_VERSION,
  formatErrorOutput,
  formatPullResult,
  formatPushResult,
  formatStatusResult,
} from "./output";

export interface CliIo {
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
  readonly readStdin?: () => Promise<string>;
  readonly env?: Record<string, string | undefined>;
}

const DEFAULT_IO: CliIo = {
  stdout: (line) => process.stdout.write(`${line}\n`),
  stderr: (line) => process.stderr.write(`${line}\n`),
  readStdin: () => new Response(Bun.stdin.stream()).text(),
};

export async function runCli(argv: readonly string[], io: CliIo = DEFAULT_IO): Promise<number> {
  let jsonMode = argv.includes("--json");
  try {
    const args = parseCliArgs(argv);
    jsonMode = args.json;
    const env = io.env ?? process.env;
    const localDir = args.localDir ?? process.cwd();

    if (args.command === "help") {
      io.stdout(CLI_HELP_TEXT.trimEnd());
      return 0;
    }
    if (args.command === "version") {
      io.stdout(CLI_VERSION);
      return 0;
    }

    if (args.command === "status") {
      const status = await teleportStatus({
        localDir,
        ...(args.sessionId !== undefined ? { sessionId: args.sessionId } : {}),
      });
      io.stdout(formatStatusResult(status, args.json));
      return 0;
    }

    if (args.command === "attach") {
      const sessionId = parseSessionId(args.sessionId, "--session");
      const remote = resolveRemoteTarget(args, localDir, env, false);
      if (remote.url === undefined) {
        throw new TeleportError("config_missing", "attach requires --remote <url> or TELEPORT_REMOTE_URL.");
      }
      const cmd = buildAttachCommand({
        serverUrl: remote.url,
        sessionId,
        ...(remote.directory !== undefined ? { directory: remote.directory } : {}),
        ...(remote.password !== undefined ? { password: remote.password } : {}),
      });
      if (args.dryRun) {
        io.stdout(args.json ? JSON.stringify({ command: cmd }) : cmd.join(" "));
        return 0;
      }
      return await runAttach({
        serverUrl: remote.url,
        sessionId,
        ...(remote.directory !== undefined ? { directory: remote.directory } : {}),
        ...(remote.password !== undefined ? { password: remote.password } : {}),
      });
    }

    if (args.command === "_remote-receive") {
      const rawText = await (io.readStdin ?? DEFAULT_IO.readStdin!)();
      const bundle = parseTeleportBundle(JSON.parse(rawText));
      const sessionId = bundle.session.info.id;
      const info = await inspectRepo(localDir);
      const nowIso = new Date().toISOString();
      const prior = await mutateSessionLease(info.gitDir, sessionId, (cur) => ({
        next: acceptRemoteLease(cur, {
          sessionId,
          leaseId: bundle.lease.lease_id,
          fromHost: bundle.lease.from_host,
          nowIso,
          force: args.force,
        }),
        result: cur,
      }));
      try {
        const mat = await materializeWorkspace({ cwd: localDir, bundle });
        io.stdout(JSON.stringify({ directory: mat.worktreeRoot, head_sha: mat.headSha }));
        return 0;
      } catch (err) {
        await mutateSessionLease(info.gitDir, sessionId, () => ({ next: prior, result: undefined }));
        throw err;
      }
    }

    if (args.command === "_remote-export") {
      const sessionId = parseSessionId(args.sessionId, "--session");
      const baseSha = args.baseSha !== undefined ? parseCommitSha(args.baseSha, "--base-sha") : undefined;
      const info = await inspectRepo(localDir);
      const captured = await captureWorkspace({
        cwd: info.worktreeRoot,
        ...(baseSha !== undefined ? { baseSha } : {}),
      });
      const leaseId = generateLeaseId();
      const nowIso = new Date().toISOString();
      await mutateSessionLease(info.gitDir, sessionId, (cur) => ({
        next: releaseRemoteLease(cur, { sessionId, leaseId, nowIso }),
        result: undefined,
      }));
      io.stdout(
        JSON.stringify({
          repo: captured.repo,
          git_bundle: captured.git_bundle,
          worktree_patch: captured.worktree_patch,
          staged_patch: captured.staged_patch,
          unstaged_patch: captured.unstaged_patch,
          untracked_archive: captured.untracked_archive,
          lease: { lease_id: leaseId, from_host: hostname(), issued_at: nowIso },
        }),
      );
      return 0;
    }

    const sessionId = parseSessionId(args.sessionId, "--session");
    const localServer = resolveLocalServerConfig(args, localDir, env);
    const maxUntracked = resolveMaxUntrackedBytes(args, localDir);

    if (args.command === "push") {
      const partialRemote = resolveRemoteTarget(args, localDir, env, true);
      const remote: RemoteTarget = {
        url: partialRemote.url!,
        directory: partialRemote.directory!,
        transport: partialRemote.transport ?? "local",
        ...(partialRemote.password !== undefined ? { password: partialRemote.password } : {}),
        ...(partialRemote.sshHost !== undefined ? { sshHost: partialRemote.sshHost } : {}),
      };
      const result = await teleportPush({
        sessionId,
        localDir,
        localServer,
        remote,
        force: args.force,
        ...(maxUntracked !== undefined ? { limits: { maxUntrackedTotalBytes: maxUntracked } } : {}),
      });
      io.stdout(formatPushResult(result, args.json));
      if (args.attach) {
        return await runAttach({
          serverUrl: result.remoteUrl,
          sessionId: result.sessionId,
          directory: result.remoteDirectory,
          ...(remote.password !== undefined ? { password: remote.password } : {}),
        });
      }
      return 0;
    }

    const partialRemote = resolveRemoteTarget(args, localDir, env, false);
    const result = await teleportPull({
      sessionId,
      localDir,
      localServer,
      ...(Object.keys(partialRemote).length > 0 ? { remote: partialRemote } : {}),
      force: args.force,
      ...(maxUntracked !== undefined ? { limits: { maxUntrackedTotalBytes: maxUntracked } } : {}),
    });
    io.stdout(formatPullResult(result, args.json));
    return 0;
  } catch (err) {
    io.stderr(formatErrorOutput(err, jsonMode));
    return isTeleportError(err) ? err.exitCode : 1;
  }
}
