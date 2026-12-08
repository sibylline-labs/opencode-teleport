import type { SessionId } from "../core/index";

/**
 * Where the session stands on the eris event bus after a teleport step.
 * - `none`: no eris, no bus daemon, or a session that never joined the bus. Nothing to hand over.
 * - `paused`: events are held for the next owner, which has not attached yet.
 * - `away`: the cloud session holds it.
 * - `local`: delivered to this machine.
 * - `failed`: eris was asked and refused. The teleport itself is unaffected.
 */
export type BusState = "none" | "paused" | "away" | "local" | "failed";

export interface BusHandoff {
  /** Stop local delivery, and wait until nothing already on its way can still reach the session. */
  pause(sessionId: SessionId): Promise<BusState>;
  /** Wait for the cloud session to take over; `paused` when it did not in time. */
  awaitTaken(sessionId: SessionId): Promise<BusState>;
  /** Deliver to this machine again. */
  resume(sessionId: SessionId): Promise<BusState>;
}

export interface ErisBusOptions {
  /** Selects the org's bus, as every eris command does from its directory. */
  readonly cwd: string;
  readonly env?: Record<string, string | undefined>;
  readonly settleMs?: number;
  readonly takenTimeoutMs?: number;
  readonly pollIntervalMs?: number;
}

/** Refusals that mean the session is not on a bus here. `bus-usage` is an eris without these commands. */
const NOT_ON_BUS = new Set(["bus-not-running", "bus-channel-unbound", "bus-usage", "eris-login-required"]);
const CALL_TIMEOUT_MS = 20_000;
/** An OpenCode bus plugin batches events for a moment before it steers them into the session. */
const SETTLE_MS = 750;
const TAKEN_TIMEOUT_MS = 45_000;
const POLL_INTERVAL_MS = 500;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function toState(value: unknown): BusState {
  return value === "paused" || value === "away" || value === "local" ? value : "failed";
}

/** Hands a session's event bus subscriptions over through the `eris` CLI, when there is one. */
export function createErisBus(options: ErisBusOptions): BusHandoff {
  const env = options.env ?? process.env;

  async function run(argv: readonly string[]): Promise<{ readonly refused: BusState } | { readonly reply: unknown }> {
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

  async function change(verb: "pause" | "resume", sessionId: SessionId): Promise<BusState> {
    const result = await run([verb, "--channel-session", sessionId]);
    if ("refused" in result) return result.refused;
    return toState(isRecord(result.reply) ? result.reply["state"] : undefined);
  }

  async function currentState(sessionId: SessionId): Promise<BusState> {
    const result = await run(["status"]);
    if ("refused" in result) return result.refused;
    if (!isRecord(result.reply)) return "failed";
    const handoffs = result.reply["handoffs"];
    if (!Array.isArray(handoffs)) return "local";
    const entry: unknown = handoffs.find((h: unknown) => isRecord(h) && h["session"] === sessionId);
    return isRecord(entry) ? toState(entry["state"]) : "local";
  }

  return {
    async pause(sessionId) {
      const state = await change("pause", sessionId);
      if (state === "paused") await Bun.sleep(options.settleMs ?? SETTLE_MS);
      return state;
    },
    async awaitTaken(sessionId) {
      const deadline = Date.now() + (options.takenTimeoutMs ?? TAKEN_TIMEOUT_MS);
      for (;;) {
        const state = await currentState(sessionId);
        if (state !== "paused" || Date.now() >= deadline) return state;
        await Bun.sleep(options.pollIntervalMs ?? POLL_INTERVAL_MS);
      }
    },
    resume: (sessionId) => change("resume", sessionId),
  };
}
