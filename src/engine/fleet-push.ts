import { createErisBus } from "../bus/index";
import { AUTO_RESUME_PROMPT, FLEET_MANIFEST_VERSION, type FleetManifest, type RunId, type SessionId, type TeleportLimits } from "../core/index";
import type { OpenCodeServerClient, OpenCodeServerConfig } from "../opencode/index";
import { CloudTransport, type CloudTransportOptions, type TeleportTransport } from "../transport/index";
import { nothingLifted, toFleetFailure, type FleetFailure, type MemberError } from "./fleet-failure";
import type { FleetPlan, PlannedMember } from "./fleet-plan";
import { forgetFleet, listFleets, saveFleet } from "./fleet-store";
import type { TeleportProgressCallback } from "./progress";
import { teleportPush, type TeleportPushResult } from "./push";

export interface FleetPushOptions {
  readonly plan: FleetPlan;
  readonly localServer: OpenCodeServerConfig;
  readonly localClient: OpenCodeServerClient;
  readonly resume?: boolean;
  readonly limits?: Partial<TeleportLimits>;
  readonly cloudOptions?: Omit<CloudTransportOptions, "apiUrl" | "runId">;
  readonly env: Record<string, string | undefined>;
  readonly onProgress?: TeleportProgressCallback;
}

export interface FleetPushResult {
  readonly fleetId: string;
  readonly leadSession: SessionId;
  readonly manifestPath: string;
  readonly lifted: readonly TeleportPushResult[];
  /** Members that passed every check and then failed to launch. They are still on this machine. */
  readonly failed: readonly FleetFailure[];
}

/** Why a sound member did not launch: another one failed first. */
class FleetStopped extends Error {}

/** Holds every member just before its upload until all of them get there, or stops them all. */
function createLaunchGate(count: number) {
  let missing = count;
  let state: "waiting" | "open" | "stopped" = "waiting";
  const gate = Promise.withResolvers<void>();
  gate.promise.catch(() => undefined);
  return {
    arrive(): Promise<void> {
      missing -= 1;
      if (missing === 0 && state === "waiting") {
        state = "open";
        gate.resolve();
      }
      return gate.promise;
    },
    /** Does nothing once the gate is open: by then the others are on their way. */
    stop(): void {
      if (state !== "waiting") return;
      state = "stopped";
      gate.reject(new FleetStopped());
    },
  };
}

/** Lets a session this lift interrupted, and then did not move, carry on here. */
async function continueHere(client: OpenCodeServerClient, { sessionId, directory }: PlannedMember): Promise<void> {
  try {
    if (!(await client.isSessionActive(sessionId))) await client.sendPrompt(sessionId, AUTO_RESUME_PROMPT, directory);
  } catch {
    // The lift's own failure is the one to report.
  }
}

function withMembers(plan: FleetPlan, earlier: FleetManifest | undefined): FleetManifest {
  const moving = new Set<string>(plan.members.map((m) => m.sessionId));
  return {
    version: FLEET_MANIFEST_VERSION,
    fleet_id: plan.fleetId,
    lead_session: plan.leadSession,
    cloud_api_url: plan.cloudApiUrl,
    created_at: earlier?.created_at ?? new Date().toISOString(),
    members: [
      ...(earlier?.members ?? []).filter((m) => !moving.has(m.session_id)),
      ...plan.members.map((m) => ({
        session_id: m.sessionId,
        title: m.title,
        directory: m.directory,
        remote_url: m.remoteUrl,
        branch: m.branch,
        clean: plan.clean,
        run_id: null,
      })),
    ],
  };
}

/**
 * Lifts the planned members in parallel. No lease is handed off and no run is started until every member is
 * quiesced, scanned again and packed; a failure before that point gives every session back.
 */
export async function teleportFleetPush(options: FleetPushOptions): Promise<FleetPushResult> {
  const { plan, localClient, env } = options;
  const gate = createLaunchGate(plan.members.length);
  const earlier = listFleets(env).find((f) => f.fleet_id === plan.fleetId);
  // Written before the launch, so an interrupted command still leaves a fleet that can be pulled.
  let manifest = withMembers(plan, earlier);
  const manifestPath = saveFleet(manifest, env);

  const recordRun = (sessionId: SessionId, runId: RunId | null): void => {
    manifest = { ...manifest, members: manifest.members.map((m) => (m.session_id === sessionId ? { ...m, run_id: runId } : m)) };
    saveFleet(manifest, env);
  };

  const launch = async (member: PlannedMember): Promise<TeleportPushResult> => {
    const cloud = new CloudTransport({ ...options.cloudOptions, env, apiUrl: plan.cloudApiUrl });
    const transport: TeleportTransport = {
      kind: "cloud",
      pushBundle: async (bundle, pushOptions) => {
        cloud.encodeBundle(bundle);
        await gate.arrive();
        return cloud.pushBundle(bundle, pushOptions);
      },
      pullBundle: (sessionId, pullOptions) => cloud.pullBundle(sessionId, pullOptions),
      remoteStatus: () => cloud.remoteStatus(),
    };
    let wasActive = false;
    try {
      wasActive = await localClient.isSessionActive(member.sessionId);
      const pushed = await teleportPush({
        sessionId: member.sessionId,
        localDir: member.directory,
        localServer: options.localServer,
        localClient,
        remote: { url: plan.cloudApiUrl, directory: "", transport: "cloud", cloudApiUrl: plan.cloudApiUrl },
        transport,
        bus: createErisBus({ cwd: member.directory, env }),
        clean: plan.clean,
        ...(options.resume !== undefined ? { resume: options.resume } : {}),
        ...(options.limits !== undefined ? { limits: options.limits } : {}),
        ...(options.onProgress !== undefined ? { onProgress: options.onProgress } : {}),
      });
      recordRun(member.sessionId, pushed.runId ?? null);
      return pushed;
    } catch (error) {
      gate.stop();
      if (wasActive && options.resume !== false) await continueHere(localClient, member);
      throw error;
    }
  };

  const settled = await Promise.allSettled(plan.members.map(launch));
  const lifted: TeleportPushResult[] = [];
  const errors: MemberError[] = [];
  settled.forEach((outcome, i) => {
    if (outcome.status === "fulfilled") lifted.push(outcome.value);
    else if (!(outcome.reason instanceof FleetStopped)) errors.push({ sessionId: plan.members[i]!.sessionId, error: outcome.reason });
  });

  if (lifted.length === 0) {
    if (earlier !== undefined) saveFleet(earlier, env);
    else forgetFleet(plan.fleetId, env);
    throw nothingLifted(errors, plan.members.length);
  }
  if (errors.length > 0) {
    const failed = new Set(errors.map((e) => e.sessionId));
    manifest = { ...manifest, members: manifest.members.filter((m) => !failed.has(m.session_id)) };
    saveFleet(manifest, env);
  }
  return { fleetId: plan.fleetId, leadSession: plan.leadSession, manifestPath, lifted, failed: errors.map(toFleetFailure) };
}
