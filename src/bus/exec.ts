import type { BusState } from "./handoff";

/** Refusals that mean the session is not on a bus here. `bus-usage` is an eris without these commands. */
const NOT_ON_BUS = new Set(["bus-not-running", "bus-channel-unbound", "bus-usage", "eris-login-required"]);
const CALL_TIMEOUT_MS = 20_000;

export interface ErisCallOptions {
  /** Selects the org's bus, as every eris command does from its directory. */
  readonly cwd: string;
  readonly env?: Record<string, string | undefined>;
}

/** Runs `eris bus <argv> --output json`: its reply, or the bus state its refusal stands for. */
export async function callErisBus(
  options: ErisCallOptions,
  argv: readonly string[],
): Promise<{ readonly refused: BusState } | { readonly reply: unknown }> {
  const env = options.env ?? process.env;
  let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    const bin = Bun.which("eris", { PATH: env["PATH"] ?? "" });
    if (bin === null) return { refused: "none" };
    proc = Bun.spawn([bin, "bus", ...argv, "--output", "json"], {
      cwd: options.cwd,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: CALL_TIMEOUT_MS,
    });
  } catch {
    return { refused: "none" };
  }
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode === 0) return { reply: parseJson(stdout) };
  const slug = /^slug: (\S+)$/m.exec(stderr)?.[1];
  return { refused: slug !== undefined && NOT_ON_BUS.has(slug) ? "none" : "failed" };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
