import { readBusRoster } from "../bus/index";
import { TeleportError } from "../core/index";
import {
  planFleet,
  readFleetManifest,
  resolveFleet,
  teleportFleetPull,
  teleportFleetPush,
  teleportFleetStatus,
} from "../engine/index";
import { OpenCodeServerClient } from "../opencode/index";
import { resolveCloudToken } from "../transport/index";
import { resolveCloudApiUrl, resolveLocalServerConfig, resolveMaxUntrackedBytes } from "./config";
import { parseFleetArgs, type FleetArgs } from "./fleet-args";
import { formatFleetPlan, formatFleetPull, formatFleetPush, formatFleetStatus } from "./fleet-output";
import { formatHelpText } from "./help";
import type { CliIo } from "./main";

/** Runs `teleport fleet <push|status|pull>`. Exits 1 when any member failed, whatever the others did. */
export async function runFleetCommand(argv: readonly string[], io: CliIo): Promise<number> {
  const args = parseFleetArgs(argv);
  if (args.action === "help") {
    io.stdout(formatHelpText("fleet"));
    return 0;
  }
  const env = io.env ?? process.env;
  const localDir = args.localDir ?? process.cwd();
  const cloudOptions = {
    ...(io.fetchFn !== undefined ? { fetchFn: io.fetchFn } : {}),
    ...(io.sleepFn !== undefined ? { sleepFn: io.sleepFn } : {}),
    ...(io.nowFn !== undefined ? { nowFn: io.nowFn } : {}),
  };
  if (args.action === "status") {
    const fleets = await teleportFleetStatus({ ...(args.fleetId !== undefined ? { fleetId: args.fleetId } : {}), cloudOptions, env });
    io.stdout(formatFleetStatus(fleets, args.json));
    return 0;
  }

  const localServer = resolveLocalServerConfig(args, localDir, env);
  const maxUntracked = resolveMaxUntrackedBytes(args, localDir);
  const shared = {
    localServer,
    localClient: new OpenCodeServerClient(localServer),
    ...(maxUntracked !== undefined ? { limits: { maxUntrackedTotalBytes: maxUntracked } } : {}),
    env,
  };
  if (args.action === "pull") {
    const manifest = args.manifest !== undefined ? importManifest(args, args.manifest, localDir, env) : await resolveFleet(env, args.fleetId);
    const result = await teleportFleetPull({
      ...shared,
      manifest,
      localDir,
      cloudOptions,
      clean: args.clean,
      resume: !args.pause,
      force: args.force,
    });
    io.stdout(formatFleetPull(result, args.json));
    return result.failed.length > 0 ? 1 : 0;
  }

  const cloudApiUrl = resolveCloudApiUrl(args, localDir, env);
  resolveCloudToken(cloudApiUrl, env, io.nowFn?.());
  const roster = await readBusRoster({ cwd: localDir, env });
  if (roster === null) {
    throw new TeleportError(
      "config_missing",
      "Cannot tell which sessions belong to the fleet: the eris event bus has no roster here. Check 'eris bus status', or lift sessions one by one with 'teleport cloud'.",
    );
  }
  const plan = await planFleet({
    ...shared,
    roster,
    cloudApiUrl,
    ...(args.leadSession !== undefined ? { leadSession: args.leadSession } : {}),
    excluded: args.excluded,
    worktrees: args.worktrees,
    clean: args.clean,
  });
  if (args.dryRun) {
    io.stdout(formatFleetPlan(plan, args.json));
    return 0;
  }
  // The runs and the spend cap are shown before anything is launched, and apart from the result on stdout.
  io.stderr(formatFleetPlan(plan, false));
  const result = await teleportFleetPush({ ...shared, plan, cloudOptions, resume: !args.pause });
  io.stdout(formatFleetPush(result, args.json));
  return result.failed.length > 0 ? 1 : 0;
}

/** A copied manifest names a cloud, and the saved or env credential would be sent there, so it must be the configured one. */
function importManifest(args: FleetArgs, path: string, localDir: string, env: Record<string, string | undefined>) {
  const manifest = readFleetManifest(path);
  const configured = resolveCloudApiUrl(args, localDir, env);
  if (manifest.cloud_api_url !== configured) {
    throw new TeleportError(
      "auth_origin_mismatch",
      `The manifest names ${manifest.cloud_api_url}, not ${configured}. Pass --url ${manifest.cloud_api_url} if you trust it.`,
      { path },
    );
  }
  return manifest;
}
