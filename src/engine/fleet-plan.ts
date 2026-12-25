import {
  CLOUD_RUN_BUDGET_USD,
  generateFleetId,
  launchedBy,
  parseSessionId,
  TeleportError,
  type RosterSession,
  type SessionId,
  type TeleportLimits,
} from "../core/index";
import { captureWorkspace, inspectRepo, readSessionLease } from "../git/index";
import type { OpenCodeServerClient, OpenCodeSessionSummary } from "../opencode/index";
import { assertCloudGithubRemote } from "../transport/index";
import { nothingLifted, type MemberError } from "./fleet-failure";
import { listFleets } from "./fleet-store";

export interface FleetPlanOptions {
  readonly roster: readonly RosterSession[];
  readonly localClient: OpenCodeServerClient;
  readonly cloudApiUrl: string;
  /** Defaults to the one session on this machine that launched others. */
  readonly leadSession?: string;
  readonly excluded?: readonly string[];
  /** Where a member really works, when that is not the directory its session started in. */
  readonly worktrees?: Readonly<Record<string, string>>;
  readonly clean?: boolean;
  readonly limits?: Partial<TeleportLimits>;
  readonly env: Record<string, string | undefined>;
}

export interface PlannedMember {
  readonly sessionId: SessionId;
  readonly title: string;
  readonly directory: string;
  readonly branch: string;
  readonly remoteUrl: string | null;
}

export interface StayingSession {
  readonly session: string;
  readonly reason: string;
}

export interface FleetPlan {
  readonly fleetId: string;
  readonly leadSession: SessionId;
  readonly cloudApiUrl: string;
  readonly clean: boolean;
  /** The sessions this lift moves, the lead first. */
  readonly members: readonly PlannedMember[];
  /** Fleet sessions it leaves where they are. */
  readonly staying: readonly StayingSession[];
  readonly runBudgetUsd: number;
  readonly totalBudgetUsd: number;
}

function asSessionId(value: string): SessionId | null {
  try {
    return parseSessionId(value);
  } catch {
    return null;
  }
}

async function chooseLead(options: FleetPlanOptions): Promise<SessionId> {
  if (options.leadSession !== undefined) return parseSessionId(options.leadSession, "--session");
  const callers = new Set(options.roster.flatMap((s) => (s.callerSession === null ? [] : [s.callerSession])));
  const here: OpenCodeSessionSummary[] = [];
  for (const caller of callers) {
    const id = asSessionId(caller);
    const session = id === null ? null : await options.localClient.getSession(id);
    if (session !== null) here.push(session);
  }
  if (here.length === 1) return here[0]!.id;
  throw new TeleportError(
    "invalid_arguments",
    here.length === 0
      ? "No OpenCode session on this machine has launched another. Pass --session <ses_id> to name the lead."
      : `Several sessions on this machine lead a fleet. Pass --session with one of:\n${here.map((s) => `  ${s.id}  ${s.title}`).join("\n")}`,
  );
}

/** Which of the fleet's sessions can move, and why the others stay. Reads only. */
async function sortMembers(options: FleetPlanOptions, lead: SessionId) {
  const children = launchedBy(options.roster, lead);
  const known = new Set<string>([lead, ...children.map((s) => s.session)]);
  const excluded = new Set(options.excluded ?? []);
  for (const named of [...excluded, ...Object.keys(options.worktrees ?? {})]) {
    if (!known.has(named)) {
      throw new TeleportError("invalid_arguments", `${named} is not in the fleet led by ${lead}.`);
    }
  }
  const moving: PlannedMember[] = [];
  const staying: StayingSession[] = [];
  const errors: MemberError[] = [];
  const runtimes = new Map(children.map((s) => [s.session, s.runtime]));
  for (const session of known) {
    const runtime = runtimes.get(session) ?? "opencode";
    const sessionId = asSessionId(session);
    const stay = (reason: string) => staying.push({ session, reason });
    if (excluded.has(session)) stay("excluded");
    else if (sessionId === null || runtime !== "opencode") stay(`runs on ${runtime}; only OpenCode sessions can be lifted`);
    else {
      const found = await options.localClient.getSession(sessionId);
      const directory = options.worktrees?.[session] ?? found?.directory ?? null;
      if (found === null) stay("not on this machine's OpenCode server");
      else if (directory === null) stay("has no directory");
      else {
        try {
          const repo = await inspectRepo(directory);
          const lease = readSessionLease(repo.gitDir, sessionId);
          if (lease?.state === "handed_off") stay(`already handed off${lease.remote?.runId !== undefined ? ` to run ${lease.remote.runId}` : ""}`);
          else moving.push({ sessionId, title: found.title, directory: repo.worktreeRoot, branch: repo.branch, remoteUrl: repo.remoteUrl });
        } catch (error) {
          errors.push({ sessionId, error });
        }
      }
    }
  }
  return { moving, staying, errors };
}

function assertOwnCheckouts(members: readonly PlannedMember[]): void {
  const owners = new Map<string, SessionId>();
  for (const { sessionId, directory } of members) {
    const other = owners.get(directory);
    if (other !== undefined) {
      throw new TeleportError(
        "invalid_arguments",
        `${other} and ${sessionId} share the checkout ${directory}, so their edits could not be told apart on the way back.\n` +
          `Name the worktree one of them works in (--worktree ${sessionId}=<path>), leave one here (--exclude ${sessionId}), or lift transcripts only (--clean).`,
        { path: directory },
      );
    }
    owners.set(directory, sessionId);
  }
}

/**
 * Decides what a lift would move and scans all of it. Nothing is changed: no lease, no bus subscription and no
 * running turn is touched, so a refusal here leaves the fleet exactly as it was.
 */
export async function planFleet(options: FleetPlanOptions): Promise<FleetPlan> {
  const lead = await chooseLead(options);
  const { moving, staying, errors } = await sortMembers(options, lead);
  const own = options.env["OPENCODE_SESSION_ID"];
  if (moving.some((m) => m.sessionId === own)) {
    throw new TeleportError(
      "invalid_arguments",
      `This command runs inside ${own}, which it would interrupt part-way. Run it from a terminal outside the fleet.`,
    );
  }
  const total = moving.length + errors.length;
  if (total === 0) {
    const why = staying.map((s) => `  - ${s.session}: ${s.reason}`).join("\n");
    throw new TeleportError("invalid_arguments", `No session in the fleet led by ${lead} can be lifted.\n${why}`);
  }
  if (options.clean !== true) assertOwnCheckouts(moving);
  for (const { sessionId, directory, remoteUrl } of moving) {
    try {
      assertCloudGithubRemote(remoteUrl);
      await captureWorkspace({
        cwd: directory,
        ...(options.clean === true ? { clean: true } : {}),
        ...(options.limits !== undefined ? { limits: options.limits } : {}),
      });
    } catch (error) {
      errors.push({ sessionId, error });
    }
  }
  if (errors.length > 0) throw nothingLifted(errors, total);
  const earlier = listFleets(options.env).find((f) => f.lead_session === lead && f.cloud_api_url === options.cloudApiUrl);
  return {
    fleetId: earlier?.fleet_id ?? generateFleetId(),
    leadSession: lead,
    cloudApiUrl: options.cloudApiUrl,
    clean: options.clean === true,
    members: moving,
    staying,
    runBudgetUsd: CLOUD_RUN_BUDGET_USD,
    totalBudgetUsd: CLOUD_RUN_BUDGET_USD * moving.length,
  };
}
