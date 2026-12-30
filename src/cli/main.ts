import { hostname } from "node:os";
import { createErisBus } from "../bus/index";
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
import {
  listOffloadableSessions,
  resolveAttachInfo,
  teleportOffload,
  teleportPull,
  teleportPush,
  teleportStatus,
} from "../engine/index";
import { captureWorkspace, inspectRepo, materializeWorkspace, mutateSessionLease } from "../git/index";
import { runAttach } from "../opencode/index";
import { CloudTransport, type CloudFetch, type RemoteTarget } from "../transport/index";
import { parseCliArgs } from "./args";
import { attachTo } from "./attach";
import { runCloudAuthCommand } from "./cloud-commands";
import {
  resolveCloudApiUrl,
  resolveLocalServerConfig,
  resolveMaxUntrackedBytes,
  resolveRemoteTarget,
} from "./config";
import { runFleetCommand } from "./fleet-command";
import {
  CLI_VERSION,
  formatErrorOutput,
  formatHelpText,
  formatOffloadResult,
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
    if (argv[0] === "fleet") return await runFleetCommand(argv.slice(1), io);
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
      const remote = resolveRemoteTarget(args, localDir, env, false);
      const resolved = await resolveAttachInfo({
        localDir,
        ...(args.sessionId !== undefined ? { sessionId: args.sessionId } : {}),
        ...(args.runId !== undefined ? { runId: args.runId } : {}),
        ...(args.cloudUrl !== undefined ? { cloudApiUrl: resolveCloudApiUrl(args, localDir, env) } : {}),
        ...(remote.url !== undefined && remote.transport !== "cloud" ? { remoteUrl: remote.url } : {}),
        ...(remote.directory !== undefined && remote.directory.length > 0 ? { remoteDir: remote.directory } : {}),
        ...(remote.password !== undefined ? { remotePassword: remote.password } : {}),
        ...(remote.rexHost !== undefined ? { rexHost: remote.rexHost } : {}),
        env,
        ...(io.fetchFn !== undefined ? { fetchFn: io.fetchFn } : {}),
      });
      if (args.dryRun) {
        io.stdout(args.json ? JSON.stringify({ command: resolved.attachCommand }) : resolved.attachCommand.join(" "));
        return 0;
      }
      const { attachPassword } = resolved;
      return await attachTo({ ...resolved, ...(attachPassword !== undefined ? { password: attachPassword } : {}) }, attachRunner);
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

    if (args.command === "offload") {
      const cloudApiUrl = resolveCloudApiUrl(args, localDir, env);
      let targetIds = [...args.sessionIds];
      if (targetIds.length === 0) {
        const currentSid = env["OPENCODE_SESSION_ID"];
        const list = await listOffloadableSessions({
          localServer,
          localDir,
          ...(currentSid !== undefined ? { currentSessionId: currentSid } : {}),
        });
        targetIds = list.filter((s) => s.active && (args.allActive || !s.isCurrent)).map((s) => s.sessionId);
        if (targetIds.length === 0 && args.allActive) {
          targetIds = list.filter((s) => s.active).map((s) => s.sessionId);
        }
      }
      if (targetIds.length === 0) {
        throw new TeleportError("invalid_arguments", "No active local sessions found to offload. Pass --session <ses_id> or --all-active.");
      }
      const result = await teleportOffload({
        sessionIds: targetIds,
        localDir,
        localServer,
        cloudApiUrl,
        ...(args.rexHost !== undefined
          ? { rex: { host: args.rexHost, directory: resolveRemoteTarget(args, localDir, env).directory ?? "" } }
          : {}),
        clean: args.clean,
        resume: !args.pause,
        force: args.force,
        env,
        ...(maxUntracked !== undefined ? { limits: { maxUntrackedTotalBytes: maxUntracked } } : {}),
        ...(io.fetchFn !== undefined ? { fetchFn: io.fetchFn } : {}),
        ...(io.sleepFn !== undefined ? { sleepFn: io.sleepFn } : {}),
        ...(io.nowFn !== undefined ? { nowFn: io.nowFn } : {}),
      });
      io.stdout(formatOffloadResult(result, args.json));
      return result.failed.length > 0 && result.succeeded.length === 0 ? 1 : 0;
    }

    if (args.command === "push") {
      const sessionId = parseSessionId(args.sessionId ?? env["OPENCODE_SESSION_ID"], "--session");
      const partialRemote = resolveRemoteTarget(args, localDir, env, true);
      const remote: RemoteTarget = {
        url: partialRemote.url ?? "",
        directory: partialRemote.directory!,
        transport: partialRemote.transport ?? "local",
        ...(partialRemote.password !== undefined ? { password: partialRemote.password } : {}),
        ...(partialRemote.sshHost !== undefined ? { sshHost: partialRemote.sshHost } : {}),
        ...(partialRemote.rexHost !== undefined ? { rexHost: partialRemote.rexHost } : {}),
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
        clean: args.clean,
        resume: !args.pause,
        force: args.force,
        ...(cloudTransport !== undefined ? { transport: cloudTransport } : {}),
        ...(maxUntracked !== undefined ? { limits: { maxUntrackedTotalBytes: maxUntracked } } : {}),
      });
      io.stdout(formatPushResult(result, args.json));
      const shouldAttach =
        args.attach || (remote.transport === "cloud" && args.invokedAs === "cloud" && isTTY && !args.noAttach && !args.json);
      if (shouldAttach) {
        const password = result.attachPassword ?? remote.password;
        const { rexHost } = remote;
        return await attachTo(
          { ...result, ...(rexHost !== undefined ? { rexHost } : {}), ...(password !== undefined ? { password } : {}) },
          attachRunner,
        );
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
      clean: args.clean,
      resume: !args.pause,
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
