import { existsSync } from "node:fs";
import { TeleportError, type FleetManifest, type FleetMember, type RunId } from "../core/index";
import { inspectRepo, readSessionLease } from "../git/index";
import { CloudTransport, githubRepoOf, type CloudRunSummary, type CloudTransportOptions } from "../transport/index";
import { listFleets } from "./fleet-store";

export interface MemberLocation {
  readonly state: "local" | "moving" | "cloud";
  readonly runId: RunId | null;
  /** The worktree the member left, when it is still there. */
  readonly checkout: string | null;
  /** Whether the lease that handed it off is in that worktree; not so on another machine. */
  readonly leaseHere: boolean;
}

/** Reads who holds a member from the lease in its worktree. With no lease to read, the recorded run holds it. */
export async function locateMember(member: FleetMember): Promise<MemberLocation> {
  const repo = existsSync(member.directory) ? await inspectRepo(member.directory).catch(() => null) : null;
  const ours = repo !== null && githubRepoOf(repo.remoteUrl) === githubRepoOf(member.remote_url);
  const checkout = ours ? repo.worktreeRoot : null;
  const lease = ours ? readSessionLease(repo.gitDir, member.session_id) : undefined;
  if (lease === undefined) {
    return { state: member.run_id === null ? "local" : "cloud", runId: member.run_id, checkout, leaseHere: false };
  }
  if (lease.state === "handed_off") {
    return { state: "cloud", runId: lease.remote?.runId ?? member.run_id, checkout, leaseHere: true };
  }
  return { state: lease.state === "handing_off" ? "moving" : "local", runId: null, checkout, leaseHere: false };
}

export interface FleetMemberStatus extends MemberLocation {
  readonly member: FleetMember;
  readonly run?: CloudRunSummary;
}

export interface FleetStatus {
  readonly manifest: FleetManifest;
  readonly members: readonly FleetMemberStatus[];
}

export async function teleportFleetStatus(options: {
  readonly fleetId?: string;
  readonly cloudOptions?: Omit<CloudTransportOptions, "apiUrl" | "runId">;
  readonly env: Record<string, string | undefined>;
}): Promise<FleetStatus[]> {
  const fleets = listFleets(options.env).filter((f) => options.fleetId === undefined || f.fleet_id === options.fleetId);
  if (options.fleetId !== undefined && fleets.length === 0) throw unknownFleet(options.fleetId);
  return Promise.all(
    fleets.map(async (manifest) => {
      const cloud = new CloudTransport({ ...options.cloudOptions, env: options.env, apiUrl: manifest.cloud_api_url });
      const members = await Promise.all(
        manifest.members.map(async (member) => {
          const location = await locateMember(member);
          // Where a session is does not depend on the cloud answering.
          const run =
            location.state === "cloud" && location.runId !== null
              ? await cloud.readRun(location.runId).catch(() => undefined)
              : undefined;
          return { member, ...location, ...(run !== undefined ? { run } : {}) };
        }),
      );
      return { manifest, members };
    }),
  );
}

function unknownFleet(fleetId: string): TeleportError {
  return new TeleportError("invalid_arguments", `No fleet ${fleetId} on this machine. Run 'teleport fleet status' to list them.`);
}

/** The fleet a pull means: the one named, else the only one with a member in the cloud. */
export async function resolveFleet(env: Record<string, string | undefined>, fleetId?: string): Promise<FleetManifest> {
  const fleets = listFleets(env);
  if (fleetId !== undefined) {
    const named = fleets.find((f) => f.fleet_id === fleetId);
    if (named === undefined) throw unknownFleet(fleetId);
    return named;
  }
  const away: FleetManifest[] = [];
  for (const fleet of fleets) {
    const locations = await Promise.all(fleet.members.map(locateMember));
    if (locations.some((l) => l.state === "cloud")) away.push(fleet);
  }
  if (away.length === 1) return away[0]!;
  throw new TeleportError(
    away.length === 0 ? "lease_not_handed_off" : "invalid_arguments",
    away.length === 0
      ? "No fleet on this machine has a session in the cloud. On another machine, pass --manifest <file>."
      : `Several fleets are in the cloud. Pass --fleet with one of: ${away.map((f) => f.fleet_id).join(", ")}.`,
  );
}
