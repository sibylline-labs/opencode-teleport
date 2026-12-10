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
import { createErisBus } from "../bus/index";
import { teleportPull, teleportPush, teleportStatus } from "../engine/index";
import { captureWorkspace, inspectRepo, materializeWorkspace, mutateSessionLease } from "../git/index";
import { buildAttachCommand, runAttach } from "../opencode/index";
import { CloudTransport, type CloudFetch, type RemoteTarget } from "../transport/index";
import { parseCliArgs } from "./args";
import { runCloudAuthCommand } from "./cloud-commands";
import { resolveLocalServerConfig, resolveMaxUntrackedBytes, resolveRemoteTarget } from "./config";
import {
  CLI_VERSION,
  formatErrorOutput,
  formatHelpText,
  formatPullResult,
  formatPushResult,
  formatStatusResult,
} from "./output";

export interface CliIo {
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
  readonly readStdin?: () => Promise<string>;
  readonly env?: Record<string, string | undefined>;
  readonly isTTY?: boolean;
  readonly fetchFn?: CloudFetch;
  readonly sleepFn?: (ms: number) => Promise<void>;
  readonly nowFn?: () => number;
  readonly spawnAttach?: typeof runAttach;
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
    const isTTY = io.isTTY ?? Boolean(process.stdout.isTTY);
    const localDir = args.localDir ?? process.cwd();
    const attachRunner = io.spawnAttach ?? runAttach;

    if (args.command === "help") {
      io.stdout(formatHelpText(args.helpTopic).trimEnd());
      return 0;
    }
    if (args.command === "version") {
      io.stdout(CLI_VERSION);
      return 0;
    }
    if (args.command === "login" || args.command === "logout" || args.command === "whoami") {
      return await runCloudAuthCommand(args, localDir, {
        stdout: io.stdout,
        stderr: io.stderr,
        env,
        isTTY,
        ...(io.fetchFn !== undefined ? { fetchFn: io.fetchFn } : {}),
        ...(io.sleepFn !== undefined ? { sleepFn: io.sleepFn } : {}),
        ...(io.nowFn !== undefined ? { nowFn: io.nowFn } : {}),
      });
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
      const attachOpts = {
        serverUrl: remote.url,
        sessionId,
        ...(remote.directory !== undefined && remote.directory.length > 0 ? { directory: remote.directory } : {}),
        ...(remote.password !== undefined ? { password: remote.password } : {}),
      };
      const cmd = buildAttachCommand(attachOpts);
      if (args.dryRun) {
        io.stdout(args.json ? JSON.stringify({ command: cmd }) : cmd.join(" "));
        return 0;
      }
      return await attachRunner(attachOpts);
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

    const localServer = resolveLocalServerConfig(args, localDir, env);
    const bus = createErisBus({ cwd: localDir, env });
    const maxUntracked = resolveMaxUntrackedBytes(args, localDir);

    if (args.command === "push") {
      const sessionId = parseSessionId(args.sessionId, "--session");
      const partialRemote = resolveRemoteTarget(args, localDir, env, true);
      const remote: RemoteTarget = {
        url: partialRemote.url!,
        directory: partialRemote.directory!,
        transport: partialRemote.transport ?? "local",
        ...(partialRemote.password !== undefined ? { password: partialRemote.password } : {}),
        ...(partialRemote.sshHost !== undefined ? { sshHost: partialRemote.sshHost } : {}),
        ...(partialRemote.cloudApiUrl !== undefined ? { cloudApiUrl: partialRemote.cloudApiUrl } : {}),
      };
      const cloudTransport =
        remote.transport === "cloud"
          ? new CloudTransport({
              apiUrl: remote.cloudApiUrl ?? remote.url,
              env,
              ...(io.fetchFn !== undefined ? { fetchFn: io.fetchFn } : {}),
              ...(io.sleepFn !== undefined ? { sleepFn: io.sleepFn } : {}),
              ...(io.nowFn !== undefined ? { nowFn: io.nowFn } : {}),
            })
          : undefined;

      const result = await teleportPush({
        sessionId,
        localDir,
        localServer,
        remote,
        bus,
        force: args.force,
        ...(cloudTransport !== undefined ? { transport: cloudTransport } : {}),
        ...(maxUntracked !== undefined ? { limits: { maxUntrackedTotalBytes: maxUntracked } } : {}),
      });
      io.stdout(formatPushResult(result, args.json));
      const shouldAttach =
        args.attach || (remote.transport === "cloud" && args.invokedAs === "cloud" && isTTY && !args.noAttach && !args.json);
      if (shouldAttach) {
        const attachPassword = result.attachPassword ?? remote.password;
        return await attachRunner({
          serverUrl: result.remoteUrl,
          sessionId: result.sessionId,
          ...(result.remoteDirectory.length > 0 ? { directory: result.remoteDirectory } : {}),
          ...(attachPassword !== undefined ? { password: attachPassword } : {}),
        });
      }
      return 0;
    }

    const partialRemote = resolveRemoteTarget(args, localDir, env, false);
    const result = await teleportPull({
      ...(args.sessionId !== undefined ? { sessionId: args.sessionId } : {}),
      ...(args.runId !== undefined ? { runId: args.runId } : {}),
      localDir,
      localServer,
      bus,
      ...(Object.keys(partialRemote).length > 0 ? { remote: partialRemote } : {}),
      cloudOptions: {
        env,
        ...(io.fetchFn !== undefined ? { fetchFn: io.fetchFn } : {}),
        ...(io.sleepFn !== undefined ? { sleepFn: io.sleepFn } : {}),
        ...(io.nowFn !== undefined ? { nowFn: io.nowFn } : {}),
      },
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
