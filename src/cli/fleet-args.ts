import { parseFleetId, TeleportError } from "../core/index";

const ACTIONS = ["push", "status", "pull"] as const;
export type FleetAction = (typeof ACTIONS)[number];

export interface FleetArgs {
  readonly action: FleetAction | "help";
  readonly leadSession?: string;
  readonly excluded: readonly string[];
  readonly worktrees: Readonly<Record<string, string>>;
  readonly fleetId?: string;
  readonly manifest?: string;
  readonly localDir?: string;
  readonly serverUrl?: string;
  readonly password?: string;
  readonly cloudUrl?: string;
  readonly maxUntrackedBytes?: number;
  readonly clean: boolean;
  readonly pause: boolean;
  readonly force: boolean;
  readonly dryRun: boolean;
  readonly json: boolean;
}

/** Each flag's one name, whether it takes a value, and the actions that read it. */
const FLAGS: Readonly<Record<string, readonly [name: string, takesValue: boolean, actions: readonly FleetAction[]]>> = {
  "--session": ["session", true, ["push"]],
  "-s": ["session", true, ["push"]],
  "--exclude": ["exclude", true, ["push"]],
  "--worktree": ["worktree", true, ["push"]],
  "--max-untracked-bytes": ["maxUntracked", true, ["push", "pull"]],
  "--dry-run": ["dryRun", false, ["push"]],
  "--fleet": ["fleet", true, ["status", "pull"]],
  "--manifest": ["manifest", true, ["pull"]],
  "--force": ["force", false, ["pull"]],
  "--clean": ["clean", false, ["push", "pull"]],
  "--session-only": ["clean", false, ["push", "pull"]],
  "--pause": ["pause", false, ["push", "pull"]],
  "--no-resume": ["pause", false, ["push", "pull"]],
  "--server": ["server", true, ["push", "pull"]],
  "--password": ["password", true, ["push", "pull"]],
  "--dir": ["dir", true, ["push", "pull"]],
  "-d": ["dir", true, ["push", "pull"]],
  "--url": ["url", true, ["push", "pull"]],
  "--cloud-url": ["url", true, ["push", "pull"]],
  "--json": ["json", false, ACTIONS],
};

function invalid(message: string): TeleportError {
  return new TeleportError("invalid_arguments", message);
}

export function parseFleetArgs(argv: readonly string[]): FleetArgs {
  const wantsHelp = argv.length === 0 || argv.some((a) => a === "--help" || a === "-h") || argv[0] === "help";
  const action = wantsHelp ? "help" : ACTIONS.find((a) => a === argv[0]);
  if (action === undefined) throw invalid(`Unknown fleet command '${argv[0]}'. Expected one of: ${ACTIONS.join(", ")}.`);

  const values = new Map<string, string[]>();
  for (let i = 1; action !== "help" && i < argv.length; i++) {
    const arg = argv[i]!;
    const flag = FLAGS[arg];
    if (flag === undefined || !flag[2].includes(action)) throw invalid(`'teleport fleet ${action}' does not take '${arg}'.`);
    const [name, takesValue] = flag;
    const value = takesValue ? argv[++i] : "";
    if (value === undefined || value.startsWith("--")) throw invalid(`Flag ${arg} requires a value.`);
    values.set(name, [...(values.get(name) ?? []), value]);
  }

  const last = (name: string): string | undefined => values.get(name)?.at(-1);
  const worktrees: Record<string, string> = {};
  for (const pair of values.get("worktree") ?? []) {
    const at = pair.indexOf("=");
    if (at < 1 || at === pair.length - 1) throw invalid(`Invalid --worktree '${pair}'. Expected <ses_id>=<path>.`);
    worktrees[pair.slice(0, at)] = pair.slice(at + 1);
  }
  const maxUntracked = last("maxUntracked");
  if (maxUntracked !== undefined && !/^[1-9]\d*$/.test(maxUntracked)) {
    throw invalid("--max-untracked-bytes must be a positive integer.");
  }
  const [lead, fleet, manifest, dir, server, password, url] = ["session", "fleet", "manifest", "dir", "server", "password", "url"].map(last);
  if (fleet !== undefined && manifest !== undefined) throw invalid("Pass --fleet or --manifest, not both.");
  return {
    action,
    excluded: values.get("exclude") ?? [],
    worktrees,
    clean: values.has("clean"),
    pause: values.has("pause"),
    force: values.has("force"),
    dryRun: values.has("dryRun"),
    json: values.has("json"),
    ...(lead !== undefined ? { leadSession: lead } : {}),
    ...(fleet !== undefined ? { fleetId: parseFleetId(fleet) } : {}),
    ...(manifest !== undefined ? { manifest } : {}),
    ...(dir !== undefined ? { localDir: dir } : {}),
    ...(server !== undefined ? { serverUrl: server } : {}),
    ...(password !== undefined ? { password } : {}),
    ...(url !== undefined ? { cloudUrl: url } : {}),
    ...(maxUntracked !== undefined ? { maxUntrackedBytes: Number(maxUntracked) } : {}),
  };
}
