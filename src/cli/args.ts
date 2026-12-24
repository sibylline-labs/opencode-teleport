import { isRunId, TeleportError } from "../core/index";
import type { TransportKind } from "../transport/index";

export type CliCommand =
  | "login"
  | "logout"
  | "whoami"
  | "push"
  | "pull"
  | "attach"
  | "offload"
  | "status"
  | "help"
  | "version"
  | "_remote-receive"
  | "_remote-export";

export type HelpTopic =
  | "login"
  | "logout"
  | "whoami"
  | "cloud"
  | "local"
  | "push"
  | "pull"
  | "attach"
  | "offload"
  | "fleet"
  | "status";

const HELP_TOPICS = new Set<HelpTopic>([
  "login",
  "logout",
  "whoami",
  "cloud",
  "local",
  "push",
  "pull",
  "attach",
  "offload",
  "fleet",
  "status",
]);

function asHelpTopic(value: string | undefined): HelpTopic | undefined {
  return value !== undefined && HELP_TOPICS.has(value as HelpTopic) ? (value as HelpTopic) : undefined;
}

export interface ParsedCliArgs {
  readonly command: CliCommand;
  readonly invokedAs?: "cloud" | "local";
  readonly helpTopic?: HelpTopic;
  readonly sessionId?: string;
  readonly sessionIds: readonly string[];
  readonly runId?: string;
  readonly localDir?: string;
  readonly serverUrl?: string;
  readonly password?: string;
  readonly remoteUrl?: string;
  readonly remotePassword?: string;
  readonly remoteDir?: string;
  readonly cloudUrl?: string;
  readonly deviceName?: string;
  readonly sshHost?: string;
  readonly rexHost?: string;
  readonly transport?: TransportKind;
  readonly baseSha?: string;
  readonly maxUntrackedBytes?: number;
  readonly attach: boolean;
  readonly noAttach: boolean;
  readonly noBrowser: boolean;
  readonly clean: boolean;
  readonly pause: boolean;
  readonly allActive: boolean;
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

function parseCommand(raw: string | undefined): { readonly command: CliCommand; readonly invokedAs?: "cloud" | "local" } {
  if (raw === undefined || raw === "-h" || raw === "--help" || raw === "help") return { command: "help" };
  if (raw === "-v" || raw === "--version" || raw === "version") return { command: "version" };
  if (raw === "login") return { command: "login" };
  if (raw === "logout") return { command: "logout" };
  if (raw === "whoami") return { command: "whoami" };
  if (raw === "push") return { command: "push" };
  if (raw === "cloud") return { command: "push", invokedAs: "cloud" };
  if (raw === "pull") return { command: "pull" };
  if (raw === "local") return { command: "pull", invokedAs: "local" };
  if (raw === "attach") return { command: "attach" };
  if (raw === "offload") return { command: "offload" };
  if (raw === "status") return { command: "status" };
  if (raw === "_remote-receive") return { command: "_remote-receive" };
  if (raw === "_remote-export") return { command: "_remote-export" };
  throw new TeleportError(
    "invalid_arguments",
    `Unknown command '${raw}'. Expected one of: login, logout, whoami, push, pull, cloud, local, attach, offload, fleet, status.`,
  );
}

const EMPTY_FLAGS = {
  sessionIds: [] as string[],
  attach: false,
  noAttach: false,
  noBrowser: false,
  clean: false,
  pause: false,
  allActive: false,
  force: false,
  dryRun: false,
  json: false,
};

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const { command, invokedAs } = parseCommand(argv[0]);
  if (command === "help") {
    const helpTopic = argv[0] === "help" ? asHelpTopic(argv[1]) : undefined;
    return { command, ...(helpTopic !== undefined ? { helpTopic } : {}), ...EMPTY_FLAGS };
  }
  if (command === "version") {
    return { command, ...EMPTY_FLAGS };
  }

  let sessionId: string | undefined;
  const sessionIds: string[] = [];
  let runId: string | undefined;
  let localDir: string | undefined;
  let serverUrl: string | undefined;
  let password: string | undefined;
  let remoteUrl: string | undefined;
  let remotePassword: string | undefined;
  let remoteDir: string | undefined;
  let cloudUrl: string | undefined;
  let deviceName: string | undefined;
  let sshHost: string | undefined;
  let rexHost: string | undefined;
  let transport: TransportKind | undefined;
  let baseSha: string | undefined;
  let maxUntrackedBytes: number | undefined;
  let attach = false;
  let noAttach = false;
  let noBrowser = false;
  let clean = false;
  let pause = false;
  let allActive = false;
  let force = false;
  let dryRun = false;
  let json = false;

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") {
      const helpTopic = asHelpTopic(invokedAs ?? command);
      return {
        command: "help",
        ...(invokedAs !== undefined ? { invokedAs } : {}),
        ...(helpTopic !== undefined ? { helpTopic } : {}),
        ...EMPTY_FLAGS,
      };
    }
    switch (arg) {
      case "--session":
      case "-s": {
        const val = readFlagValue(argv, i++, arg);
        sessionId = val;
        sessionIds.push(val);
        break;
      }
      case "--run":
        runId = readFlagValue(argv, i++, arg);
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
      case "--url":
      case "--cloud-url":
        cloudUrl = readFlagValue(argv, i++, arg);
        break;
      case "--device":
        deviceName = readFlagValue(argv, i++, arg);
        break;
      case "--ssh":
        sshHost = readFlagValue(argv, i++, arg);
        break;
      case "--to": case "--rex-host": { rexHost = readFlagValue(argv, i++, arg); break; }
      case "--transport": {
        const val = readFlagValue(argv, i++, arg);
        if (val !== "local" && val !== "rpc" && val !== "ssh" && val !== "rex" && val !== "cloud") {
          throw new TeleportError("invalid_arguments", `Invalid --transport '${val}'. Expected: cloud, local, rex, rpc, or ssh.`);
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
      case "--no-attach":
      case "--bg":
      case "--detach":
        noAttach = true;
        break;
      case "--no-browser":
        noBrowser = true;
        break;
      case "--clean":
      case "--session-only":
        clean = true;
        break;
      case "--pause":
      case "--no-resume":
        pause = true;
        break;
      case "--all":
      case "--all-active":
        allActive = true;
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
        if ((command === "pull" || command === "attach") && !arg.startsWith("-") && runId === undefined && isRunId(arg)) {
          runId = arg;
          break;
        }
        throw new TeleportError("invalid_arguments", `Unknown flag or positional argument: '${arg}'.`);
    }
  }

  return {
    command,
    ...(invokedAs !== undefined ? { invokedAs } : {}),
    sessionIds,
    attach,
    noAttach,
    noBrowser,
    clean,
    pause,
    allActive,
    force,
    dryRun,
    json,
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(runId !== undefined ? { runId } : {}),
    ...(localDir !== undefined ? { localDir } : {}),
    ...(serverUrl !== undefined ? { serverUrl } : {}),
    ...(password !== undefined ? { password } : {}),
    ...(remoteUrl !== undefined ? { remoteUrl } : {}),
    ...(remotePassword !== undefined ? { remotePassword } : {}),
    ...(remoteDir !== undefined ? { remoteDir } : {}),
    ...(cloudUrl !== undefined ? { cloudUrl } : {}),
    ...(deviceName !== undefined ? { deviceName } : {}),
    ...(sshHost !== undefined ? { sshHost } : {}),
    ...(rexHost !== undefined ? { rexHost } : {}),
    ...(transport !== undefined ? { transport } : {}),
    ...(baseSha !== undefined ? { baseSha } : {}),
    ...(maxUntrackedBytes !== undefined ? { maxUntrackedBytes } : {}),
  };
}
