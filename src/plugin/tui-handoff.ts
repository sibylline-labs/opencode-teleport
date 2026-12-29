import { fileURLToPath } from "node:url";
import { findRex } from "../transport/index";

export interface AttachHandoffTarget {
  readonly sessionId: string;
  readonly runId?: string;
  readonly remoteUrl?: string;
  readonly remoteDirectory?: string;
  readonly cloudApiUrl?: string;
  readonly directory?: string;
}

/** Finds the `rex` binary when running inside a live Rex multiplexer session. */
export function resolveRexBinary(env: Record<string, string | undefined> = process.env): string | null {
  if (!env["REX_SERVER"] && !env["REX_BLOCK"] && !env["REX_SESSION"]) return null;
  return findRex(env);
}

const REX_URL_PREFIX = "rex://";

/** The Rex host a lease or push result names, or null for any other remote. */
export function rexHostOf(remoteUrl: string | undefined): string | null {
  return remoteUrl?.startsWith(REX_URL_PREFIX) === true ? decodeURIComponent(remoteUrl.slice(REX_URL_PREFIX.length)) : null;
}

/**
 * Builds a secret-free CLI attach command that works both with a global `teleport` binary
 * and when installed solely as an OpenCode plugin (falling back to `bun <pkg>/bin/teleport.ts`).
 */
export function buildSelfAttachCommand(
  target: AttachHandoffTarget,
  env: Record<string, string | undefined> = process.env,
): string[] {
  const globalBin = Bun.which("teleport", { PATH: env["PATH"] ?? "" });
  const prefix =
    globalBin !== null
      ? ["teleport"]
      : [Bun.which("bun", { PATH: env["PATH"] ?? "" }) ?? "bun", fileURLToPath(new URL("../../bin/teleport.ts", import.meta.url))];

  const args = [...prefix, "attach", "--session", target.sessionId];
  if (target.runId !== undefined) {
    args.push("--run", target.runId);
    if (target.cloudApiUrl !== undefined) args.push("--cloud-url", target.cloudApiUrl);
  } else if (target.remoteUrl !== undefined && !target.remoteUrl.startsWith("rex:")) {
    // A `rex:` URL only names the host in the lease, which `teleport attach` reads for itself.
    args.push("--remote", target.remoteUrl);
    if (target.remoteDirectory !== undefined && target.remoteDirectory.length > 0) {
      args.push("--remote-dir", target.remoteDirectory);
    }
  }
  if (target.directory !== undefined && target.directory.length > 0) {
    args.push("--dir", target.directory);
  }
  return args;
}

/**
 * Builds a secret-free `rex run` argv that attaches in a new Rex window/block.
 * Credentials are never placed in argv or Rex `--env` metadata; the spawned `teleport attach`
 * mints a short-lived DAT in memory from `~/.config/opencode-teleport/credentials.json`.
 */
export function buildRexAttachArgs(
  target: AttachHandoffTarget,
  env: Record<string, string | undefined> = process.env,
): string[] {
  const args: string[] = [];
  const rexServer = env["REX_SERVER"]?.trim();
  if (rexServer !== undefined && rexServer.length > 0) {
    args.push("-S", rexServer);
  }
  const shortId = target.runId !== undefined ? target.runId.slice(-6) : target.sessionId.slice(-6);
  args.push("run", "--label", `${rexHostOf(target.remoteUrl) ?? "cloud"} · ${shortId}`);
  if (target.directory !== undefined && target.directory.length > 0) {
    args.push("-c", target.directory);
  }
  args.push("--", ...buildSelfAttachCommand(target, env));
  return args;
}

export async function openAttachedInRex(
  target: AttachHandoffTarget,
  env: Record<string, string | undefined> = process.env,
): Promise<{ readonly opened: boolean; readonly error?: string }> {
  const rexBin = resolveRexBinary(env);
  if (rexBin === null) return { opened: false };
  try {
    const proc = Bun.spawn([rexBin, ...buildRexAttachArgs(target, env)], {
      cwd: target.directory ?? process.cwd(),
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 15_000,
    });
    const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    if (exitCode === 0) return { opened: true };
    return { opened: false, error: stderr.trim() || `rex exited with code ${exitCode}` };
  } catch (err) {
    return { opened: false, error: err instanceof Error ? err.message : "Failed to launch Rex block." };
  }
}

export function buildDashRunUrl(runId: string, cloudApiUrl?: string): string {
  const host = cloudApiUrl !== undefined ? new URL(cloudApiUrl).hostname : "api.sibylline.group";
  const dashOrigin = host === "api.sibylline.group" ? "https://dash.sibylline.group" : `https://${host}`;
  return `${dashOrigin}/demeter/runs/${runId}`;
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  const candidates: readonly (readonly string[])[] =
    process.platform === "darwin"
      ? [["pbcopy"]]
      : process.platform === "win32"
        ? [["clip"]]
        : [
            ["wl-copy"],
            ["xclip", "-selection", "clipboard"],
            ["xsel", "--clipboard", "--input"],
          ];
  for (const cmd of candidates) {
    const bin = Bun.which(cmd[0]!);
    if (bin === null) continue;
    try {
      const proc = Bun.spawn([bin, ...cmd.slice(1)], {
        stdin: new TextEncoder().encode(text),
        stdout: "ignore",
        stderr: "ignore",
        timeout: 5_000,
      });
      if ((await proc.exited) === 0) return true;
    } catch {
      continue;
    }
  }
  return false;
}

export async function openExternalUrl(url: string): Promise<boolean> {
  const cmd =
    process.platform === "darwin"
      ? ["open", url]
      : process.platform === "win32"
        ? ["cmd", "/c", "start", "", url]
        : ["xdg-open", url];
  try {
    const proc = Bun.spawn(cmd, { stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 5_000 });
    return (await proc.exited) === 0;
  } catch {
    return false;
  }
}
