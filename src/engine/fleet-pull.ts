import { basename, dirname, join } from "node:path";
import { createErisBus } from "../bus/index";
import { TeleportError, type FleetManifest, type FleetMember, type SessionId, type TeleportLimits } from "../core/index";
import { addDetachedWorktree, inspectRepo, removeUnusedWorktree, worktreeWithBranch } from "../git/index";
import type { OpenCodeServerClient, OpenCodeServerConfig } from "../opencode/index";
import { githubRepoOf, type CloudTransportOptions } from "../transport/index";
import { toFleetFailure, type FleetFailure, type MemberError } from "./fleet-failure";
import { locateMember, type MemberLocation } from "./fleet-status";
import { forgetFleet, saveFleet } from "./fleet-store";
import type { TeleportProgressCallback } from "./progress";
import { teleportPull, type TeleportPullResult } from "./pull";

export interface FleetPullOptions {
  readonly manifest: FleetManifest;
  /** A clone to add worktrees to, for members whose own worktree is not on this machine. */
  readonly localDir: string;
  readonly localServer: OpenCodeServerConfig;
  readonly localClient: OpenCodeServerClient;
  /** Bring transcripts back and leave local files alone, whatever way the members left. */
  readonly clean?: boolean;
  readonly resume?: boolean;
  readonly force?: boolean;
  readonly limits?: Partial<TeleportLimits>;
  readonly cloudOptions?: Omit<CloudTransportOptions, "apiUrl" | "runId">;
  readonly env: Record<string, string | undefined>;
  readonly onProgress?: TeleportProgressCallback;
}

export interface FleetPulled extends TeleportPullResult {
  readonly directory: string;
}

export interface FleetPullResult {
  readonly fleetId: string;
  readonly pulled: readonly FleetPulled[];
  /** Members still in the cloud. Running the pull again retries them. */
  readonly failed: readonly FleetFailure[];
  /** Members that were on this machine already. */
  readonly alreadyLocal: readonly SessionId[];
}

interface Landing {
  readonly directory: string;
  /** This pull made the worktree, so it removes it again when the member does not arrive. */
  readonly added: boolean;
}

/** Where a member lands: its own worktree, else the one that has its branch, else a new one beside the clone. */
async function landingFor(member: FleetMember, location: MemberLocation, options: FleetPullOptions): Promise<Landing> {
  if (location.checkout !== null) return { directory: location.checkout, added: false };
  const clone = await inspectRepo(options.localDir).catch(() => null);
  const wanted = githubRepoOf(member.remote_url);
  if (clone === null || wanted === null || githubRepoOf(clone.remoteUrl) !== wanted) {
    throw new TeleportError(
      "config_missing",
      `${member.directory} is not a checkout of ${wanted ?? "its repository"} here. Clone it and run 'teleport fleet pull' from inside the clone.`,
      { path: member.directory },
    );
  }
  const taken = await worktreeWithBranch(clone.worktreeRoot, member.branch);
  if (taken !== null) return { directory: taken, added: false };
  const directory = join(dirname(clone.worktreeRoot), `${basename(clone.worktreeRoot)}-fleet`, member.session_id);
  await addDetachedWorktree(clone.worktreeRoot, directory);
  return { directory, added: true };
}

/** Brings every member still in the cloud back. One that fails stays there and does not hold the others up. */
export async function teleportFleetPull(options: FleetPullOptions): Promise<FleetPullResult> {
  const { manifest, localClient, env } = options;
  const alreadyLocal: SessionId[] = [];
  const errors: MemberError[] = [];
  const returning: { readonly member: FleetMember; readonly location: MemberLocation; readonly landing: Landing }[] = [];
  // One at a time: two `git worktree add` in one repository can collide.
  for (const member of manifest.members) {
    const location = await locateMember(member);
    if (location.state === "local") {
      alreadyLocal.push(member.session_id);
      continue;
    }
    try {
      if (location.state === "moving") {
        throw new TeleportError("lease_in_flight", "Its lift has not finished. Pull again once it has, or push again if it was interrupted.");
      }
      returning.push({ member, location, landing: await landingFor(member, location, options) });
    } catch (error) {
      errors.push({ sessionId: member.session_id, error });
    }
  }

  const pull = async ({ member, location, landing }: (typeof returning)[number]): Promise<FleetPulled> => {
    try {
      const result = await teleportPull({
        sessionId: member.session_id,
        ...(location.leaseHere || location.runId === null
          ? {}
          : { runId: location.runId, remote: { cloudApiUrl: manifest.cloud_api_url } }),
        clean: options.clean === true || member.clean,
        localDir: landing.directory,
        localServer: options.localServer,
        localClient,
        bus: createErisBus({ cwd: landing.directory, env }),
        cloudOptions: { ...options.cloudOptions, env },
        ...(options.resume !== undefined ? { resume: options.resume } : {}),
        ...(options.force !== undefined ? { force: options.force } : {}),
        ...(options.limits !== undefined ? { limits: options.limits } : {}),
        ...(options.onProgress !== undefined ? { onProgress: options.onProgress } : {}),
      });
      return { ...result, directory: landing.directory };
    } catch (error) {
      if (landing.added) await removeUnusedWorktree(options.localDir, landing.directory);
      throw error;
    }
  };

  const settled = await Promise.allSettled(returning.map(pull));
  const pulled: FleetPulled[] = [];
  settled.forEach((outcome, i) => {
    if (outcome.status === "fulfilled") pulled.push(outcome.value);
    else errors.push({ sessionId: returning[i]!.member.session_id, error: outcome.reason });
  });

  if (errors.length === 0) forgetFleet(manifest.fleet_id, env);
  else {
    const landed = new Map(pulled.map((p) => [p.sessionId, p.directory]));
    const members = manifest.members.map((m) => ({ ...m, directory: landed.get(m.session_id) ?? m.directory }));
    saveFleet({ ...manifest, members }, env);
  }
  return { fleetId: manifest.fleet_id, pulled, failed: errors.map(toFleetFailure), alreadyLocal };
}
