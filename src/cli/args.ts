import { TeleportError } from "../core/index";
import type { TransportKind } from "../transport/index";

export type CliCommand =
  | "push"
  | "pull"
  | "attach"
  | "status"
  | "help"
  | "version"
  | "_remote-receive"
  | "_remote-export";

export interface ParsedCliArgs {
  readonly command: CliCommand;
  readonly sessionId?: string;
  readonly localDir?: string;
  readonly serverUrl?: string;
  readonly password?: string;
  readonly remoteUrl?: string;
  readonly remotePassword?: string;
  readonly remoteDir?: string;
  readonly sshHost?: string;
  readonly transport?: TransportKind;
  readonly baseSha?: string;
  readonly maxUntrackedBytes?: number;
  readonly attach: boolean;
  readonly force: boolean;
  readonly dryRun: boolean;
  readonly json: boolean;
}

function readFlagValue(argv: readonly string[], idx: number, flag: string): string {
  const val = argv[idx + 1];
  if (val === undefined || val.startsWith("--")) {
    throw new TeleportError("invalid_arguments", `Flag ${flag} requires a value.`);
  }
  return val;
}

function parseCommand(raw: string | undefined): CliCommand {
  if (raw === undefined || raw === "-h" || raw === "--help" || raw === "help") return "help";
  if (raw === "-v" || raw === "--version" || raw === "version") return "version";
  if (raw === "push" || raw === "cloud") return "push";
  if (raw === "pull" || raw === "local") return "pull";
  if (raw === "attach") return "attach";
  if (raw === "status") return "status";
  if (raw === "_remote-receive") return "_remote-receive";
  if (raw === "_remote-export") return "_remote-export";
  throw new TeleportError(
    "invalid_arguments",
    `Unknown command '${raw}'. Expected one of: push, pull, cloud, local, attach, status.`,
  );
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const command = parseCommand(argv[0]);
  if (command === "help" || command === "version") {
    return { command, attach: false, force: false, dryRun: false, json: false };
  }

  let sessionId: string | undefined;
  let localDir: string | undefined;
  let serverUrl: string | undefined;
  let password: string | undefined;
  let remoteUrl: string | undefined;
  let remotePassword: string | undefined;
  let remoteDir: string | undefined;
  let sshHost: string | undefined;
  let transport: TransportKind | undefined;
  let baseSha: string | undefined;
  let maxUntrackedBytes: number | undefined;
  let attach = false;
  let force = false;
  let dryRun = false;
  let json = false;

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") {
      return { command: "help", attach: false, force: false, dryRun: false, json: false };
    }
    switch (arg) {
      case "--session":
      case "-s":
        sessionId = readFlagValue(argv, i++, arg);
        break;
      case "--dir":
      case "-d":
        localDir = readFlagValue(argv, i++, arg);
        break;
      case "--server":
        serverUrl = readFlagValue(argv, i++, arg);
        break;
      case "--password":
        password = readFlagValue(argv, i++, arg);
        break;
      case "--remote":
        remoteUrl = readFlagValue(argv, i++, arg);
        break;
      case "--remote-password":
        remotePassword = readFlagValue(argv, i++, arg);
        break;
      case "--remote-dir":
        remoteDir = readFlagValue(argv, i++, arg);
        break;
      case "--ssh":
        sshHost = readFlagValue(argv, i++, arg);
        break;
      case "--transport": {
        const val = readFlagValue(argv, i++, arg);
        if (val !== "local" && val !== "rpc" && val !== "ssh") {
          throw new TeleportError("invalid_arguments", `Invalid --transport '${val}'. Expected: local, rpc, or ssh.`);
        }
        transport = val;
        break;
      }
      case "--base-sha":
        baseSha = readFlagValue(argv, i++, arg);
        break;
      case "--max-untracked-bytes": {
        const rawNum = readFlagValue(argv, i++, arg);
        const parsed = Number.parseInt(rawNum, 10);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          throw new TeleportError("invalid_arguments", "--max-untracked-bytes must be a positive integer.");
        }
        maxUntrackedBytes = parsed;
        break;
      }
      case "--attach":
        attach = true;
        break;
      case "--force":
        force = true;
        break;
      case "--dry-run":
        dryRun = true;
        break;
      case "--json":
        json = true;
        break;
      default:
        throw new TeleportError("invalid_arguments", `Unknown flag or positional argument: '${arg}'.`);
    }
  }

  return {
    command,
    attach,
    force,
    dryRun,
    json,
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(localDir !== undefined ? { localDir } : {}),
    ...(serverUrl !== undefined ? { serverUrl } : {}),
    ...(password !== undefined ? { password } : {}),
    ...(remoteUrl !== undefined ? { remoteUrl } : {}),
    ...(remotePassword !== undefined ? { remotePassword } : {}),
    ...(remoteDir !== undefined ? { remoteDir } : {}),
    ...(sshHost !== undefined ? { sshHost } : {}),
    ...(transport !== undefined ? { transport } : {}),
    ...(baseSha !== undefined ? { baseSha } : {}),
    ...(maxUntrackedBytes !== undefined ? { maxUntrackedBytes } : {}),
  };
}
