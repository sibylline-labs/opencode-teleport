import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseFleetId, parseFleetManifest, TeleportError, type FleetManifest } from "../core/index";

type Env = Record<string, string | undefined>;

/** Per user, not per repository: one fleet spans worktrees, and often repositories. */
function fleetsDir(env: Env): string {
  const xdg = env["XDG_STATE_HOME"]?.trim();
  const base = xdg !== undefined && xdg.length > 0 ? xdg : join(homedir(), ".local", "state");
  return join(base, "opencode-teleport", "fleets");
}

export function fleetManifestPath(fleetId: string, env: Env): string {
  return join(fleetsDir(env), `${parseFleetId(fleetId)}.json`);
}

export function readFleetManifest(path: string): FleetManifest {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new TeleportError("config_missing", `Cannot read a fleet manifest at ${path}.`, { path });
  }
  return parseFleetManifest(raw);
}

export function listFleets(env: Env): FleetManifest[] {
  const dir = fleetsDir(env);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => readFleetManifest(join(dir, name)))
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
}

export function saveFleet(manifest: FleetManifest, env: Env): string {
  const path = fleetManifestPath(manifest.fleet_id, env);
  mkdirSync(fleetsDir(env), { recursive: true, mode: 0o700 });
  const temp = `${path}.tmp.${randomUUID()}`;
  writeFileSync(temp, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, path);
  return path;
}

export function forgetFleet(fleetId: string, env: Env): void {
  rmSync(fleetManifestPath(fleetId, env), { force: true });
}
