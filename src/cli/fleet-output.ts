import type { FleetFailure, FleetPlan, FleetPullResult, FleetPushResult, FleetStatus } from "../engine/index";

const usd = (amount: number): string => `$${amount.toFixed(2)}`;
const failureLines = (failed: readonly FleetFailure[]): string[] => failed.map((f) => `  x ${f.sessionId} [${f.code}]: ${f.message}`);

export function formatFleetPlan(plan: FleetPlan, asJson: boolean): string {
  if (asJson) return JSON.stringify(plan, null, 2);
  const lines = [
    `Fleet ${plan.fleetId}: ${plan.members.length} cloud run(s), up to ${usd(plan.totalBudgetUsd)} in total (${usd(plan.runBudgetUsd)} each)`,
  ];
  for (const m of plan.members) {
    lines.push(`  + ${m.sessionId}${m.sessionId === plan.leadSession ? " (lead)" : ""} ${m.title}`, `      ${m.directory} (${m.branch})`);
  }
  for (const s of plan.staying) lines.push(`  - ${s.session} stays: ${s.reason}`);
  return lines.join("\n");
}

export function formatFleetPush(result: FleetPushResult, asJson: boolean): string {
  // Attach passwords stay out of every output; 'teleport attach' mints a fresh one.
  const lifted = result.lifted.map((r) => ({
    sessionId: r.sessionId,
    ...(r.runId !== undefined ? { runId: r.runId } : {}),
    branch: r.branch,
    remoteUrl: r.remoteUrl,
    resumed: r.resumed,
    ...(r.bus !== undefined ? { bus: r.bus } : {}),
  }));
  if (asJson) return JSON.stringify({ ...result, lifted }, null, 2);
  const lines = [`Lifted ${lifted.length} session(s) to Cloud as fleet ${result.fleetId} (${result.failed.length} failed)`];
  for (const r of lifted) {
    const lead = r.sessionId === result.leadSession ? " (lead)" : "";
    lines.push(`  + ${r.sessionId}${lead} -> ${r.runId ?? r.remoteUrl}${r.resumed ? " (resumed)" : ""}${r.bus !== undefined ? ` bus: ${r.bus}` : ""}`);
  }
  lines.push(...failureLines(result.failed));
  if (result.failed.length > 0) lines.push("  The failed sessions are still on this machine. Run the same command again to lift them.");
  lines.push(`  manifest: ${result.manifestPath}`, `  pull:     teleport fleet pull --fleet ${result.fleetId}`);
  return lines.join("\n");
}

export function formatFleetStatus(fleets: readonly FleetStatus[], asJson: boolean): string {
  if (asJson) return JSON.stringify({ fleets }, null, 2);
  if (fleets.length === 0) return "No fleets on this machine.";
  return fleets
    .flatMap(({ manifest, members }) => {
      const runs = members.flatMap((m) => (m.run === undefined ? [] : [m.run]));
      const spent = runs.reduce((sum, r) => sum + r.spentUsd, 0);
      const cap = runs.reduce((sum, r) => sum + r.budgetUsd, 0);
      const away = members.filter((m) => m.state === "cloud").length;
      return [
        `Fleet ${manifest.fleet_id}: ${away} of ${members.length} session(s) in the cloud${runs.length > 0 ? `, ${usd(spent)} of ${usd(cap)} spent` : ""}`,
        ...members.map(({ member, state, runId, run }) => {
          const lead = member.session_id === manifest.lead_session ? " (lead)" : "";
          const where = state === "cloud" && runId !== null ? `cloud, run ${runId} ${run?.status ?? "(status unavailable)"}` : state;
          return `  ${member.session_id}${lead}: ${where}  ${member.title}`;
        }),
      ];
    })
    .join("\n");
}

export function formatFleetPull(result: FleetPullResult, asJson: boolean): string {
  if (asJson) return JSON.stringify(result, null, 2);
  const lines = [`Pulled ${result.pulled.length} session(s) of fleet ${result.fleetId} back (${result.failed.length} failed)`];
  for (const p of result.pulled) {
    lines.push(`  + ${p.sessionId} -> ${p.directory} (${p.branch})${p.resumed ? " (resumed)" : ""}`);
    if (p.modelWarning !== undefined) lines.push(`      warning: ${p.modelWarning}`);
  }
  for (const id of result.alreadyLocal) lines.push(`  = ${id} was already here`);
  lines.push(...failureLines(result.failed));
  if (result.failed.length > 0) lines.push("  The failed sessions are still in the cloud. Run 'teleport fleet pull' again to retry them.");
  return lines.join("\n");
}
