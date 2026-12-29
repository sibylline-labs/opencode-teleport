import { existsSync } from "node:fs";
import { join } from "node:path";
import { TeleportError } from "../core/index";

export type RexProcess = Bun.Subprocess<"ignore", "pipe", "pipe">;

const MAX_REX_MESSAGE = 400;

/** The `rex` binary: on PATH, or in the REX_BIN_DIR that a server started from a Rex pane inherits without the PATH. */
export function findRex(env: Record<string, string | undefined> = process.env): string | null {
  const onPath = Bun.which("rex", { PATH: env["PATH"] ?? "" });
  if (onPath !== null) return onPath;
  const binDir = env["REX_BIN_DIR"]?.trim() ?? "";
  const bundled = join(binDir, "rex");
  return binDir.length > 0 && existsSync(bundled) ? bundled : null;
}

/** Starts `rex` with an argv array; `signal` ends it. */
export function spawnRex(args: readonly string[], signal?: AbortSignal): RexProcess {
  signal?.throwIfAborted();
  const rex = findRex();
  if (rex === null) {
    throw new TeleportError("config_missing", "The rex transport needs the rex CLI, and rex is not on PATH.");
  }
  return Bun.spawn([rex, ...args], {
    env: process.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    ...(signal !== undefined ? { signal } : {}),
  });
}

/** Rex's own words for a failure: its error, without the usage text, on one line. */
export function rexMessage(stderr: string, code: number | null): string {
  const said = (stderr.split(/\n\s*Usage:/)[0] ?? "").replace(/\s+/g, " ").replace(/^\s*Error: /, "").trim();
  return said.length > 0 ? said.slice(0, MAX_REX_MESSAGE) : `rex exited with status ${code ?? "unknown"}`;
}

/** Runs `rex` to completion and returns its stdout. `what` opens the message when it fails. */
export async function runRex(args: readonly string[], what: string, signal?: AbortSignal): Promise<string> {
  const proc = spawnRex(args, signal);
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new TeleportError("transport_error", `${what}: ${rexMessage(stderr, code)}`);
  return stdout;
}

export async function runRexJson(args: readonly string[], what: string, signal?: AbortSignal): Promise<unknown> {
  const stdout = await runRex(args, what, signal);
  try {
    return JSON.parse(stdout) as unknown;
  } catch {
    throw new TeleportError("transport_error", `${what}: rex printed something other than JSON.`);
  }
}
