import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { HeraHttp } from "@sibylline-labs/hera/http";
import * as Effect from "effect/Effect";
import { TeleportError } from "../core/index";
import { rexMessage, runRex, spawnRex } from "./rex-cli";
import { resolveRexHost } from "./rex-hosts";
import { readRemoteService } from "./rex-service";

/** Past Rex's own 10 s connection limit, so a host that cannot be reached is reported in Rex's words. */
const READY_TIMEOUT_MS = 15_000;
const READY_ATTEMPT_MS = 2_000;
const READY_INTERVAL_MS = 50;
/** Ctrl-C also reaches the rex child, whose exit can be seen before this process's own signal. */
const SIGNAL_GRACE_MS = 100;
const STOP_TIMEOUT_MS = 2_000;
const SESSION_KILL_TIMEOUT_MS = 5_000;

/** The remote opencode server, reached through a tunnel that lives as long as the callback. */
export interface RexServer {
  readonly url: string;
  readonly password?: string;
}

interface Tunnel {
  readonly url: string;
  /** Rejects, with Rex's own error, once the tunnel's process ends. */
  readonly gone: Promise<never>;
  stop(): Promise<void>;
}

function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => {
        if (address === null || typeof address === "string") reject(new Error("no loopback port"));
        else resolve(address.port);
      });
    });
  });
}

async function openTunnel(label: string, session: string, target: string, signal: AbortSignal): Promise<Tunnel> {
  const port = await freeLoopbackPort();
  const proc = spawnRex(["-S", label, "forward", "new", "-s", session, "-L", `127.0.0.1:${port}:${target}`], signal);
  const stderr = new Response(proc.stderr).text();
  const gone = proc.exited.then(async (code) => {
    const why = rexMessage(await stderr, code);
    throw new TeleportError("transport_error", `The Rex tunnel to '${label}' closed: ${why}`);
  });
  gone.catch(() => {});
  return {
    url: `http://127.0.0.1:${port}`,
    gone,
    stop: async () => {
      proc.kill("SIGTERM");
      const stopped = await Promise.race([proc.exited.then(() => true), Bun.sleep(STOP_TIMEOUT_MS).then(() => false)]);
      if (!stopped) proc.kill("SIGKILL");
    },
  };
}

/**
 * One probe of `/health`, with no credential. Any reply below 500 means opencode is answering;
 * a refusal such as 401 or 404 counts.
 */
export function probeAnswering(url: string, signal?: AbortSignal): Promise<boolean> {
  const probe = HeraHttp.get(`${url}/health`, { timeoutMs: READY_ATTEMPT_MS, onMaxBytes: "truncate" }).pipe(
    Effect.match({
      onSuccess: () => true,
      onFailure: (error) => error.status !== undefined && error.status < 500,
    }),
  );
  return Effect.runPromise(probe, signal ? { signal } : undefined);
}

/** Rex accepts a connection before it knows whether the far side answers, so only an HTTP reply counts. */
async function waitUntilAnswering(url: string, label: string, signal: AbortSignal): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    // An abort rejects the probe; the next pass reports the signal's own reason.
    if (await probeAnswering(url, signal).catch(() => false)) return;
    await Bun.sleep(READY_INTERVAL_MS);
  }
  throw new TeleportError(
    "transport_error",
    `The Rex tunnel to '${label}' opened, but opencode did not answer through it within ${READY_TIMEOUT_MS / 1000} s. Is 'opencode serve --service' still running there?`,
  );
}

/** Turns the first SIGINT, SIGTERM or SIGHUP (its terminal was closed) into an abort. A second one ends the process as if nothing listened. */
function abortOnSignal(op: AbortController): () => void {
  const onInt = (): void => abort(new TeleportError("interrupted", "Interrupted. The Rex tunnel was closed."));
  const onTerm = (): void => abort(new TeleportError("terminated", "Terminated. The Rex tunnel was closed."));
  const dispose = (): void => {
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onTerm);
    process.off("SIGHUP", onTerm);
  };
  const abort = (reason: TeleportError): void => {
    dispose();
    op.abort(reason);
  };
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  process.on("SIGHUP", onTerm);
  return dispose;
}

/**
 * Runs `fn` against the opencode server on Rex host `host`. The host is checked first, then everything happens in a
 * Rex session made for this call (`cp` and `forward` need one, and a host may have none). The tunnel and that
 * session are gone when this settles, whether by success, an error, SIGINT, SIGTERM or SIGHUP.
 */
export async function withRexServer<T>(host: string, fn: (server: RexServer) => Promise<T>): Promise<T> {
  const op = new AbortController();
  const dispose = abortOnSignal(op);
  const interrupted = new Promise<never>((_, reject) => {
    op.signal.addEventListener("abort", () => reject(op.signal.reason), { once: true });
  });
  const session = `teleport-${randomBytes(6).toString("hex")}`;
  const opened: { label?: string; tunnel?: Tunnel } = {};

  const work = (async (): Promise<T> => {
    const label = await resolveRexHost(host, op.signal);
    opened.label = label;
    // The session outlives its command, so one that ends at once leaves an empty session to work in.
    await runRex(["-S", label, "new", session, "--shell", "none", "--", "true"], `Could not open a session on Rex host '${label}'`, op.signal);
    const service = await readRemoteService(label, session, op.signal);
    const tunnel = await openTunnel(label, session, service.target, op.signal);
    opened.tunnel = tunnel;
    const settled = new AbortController();
    const answering = waitUntilAnswering(tunnel.url, label, AbortSignal.any([op.signal, settled.signal]));
    await Promise.race([answering, tunnel.gone]).finally(() => settled.abort());
    const server = { url: tunnel.url, ...(service.password !== undefined ? { password: service.password } : {}) };
    return await Promise.race([fn(server), tunnel.gone]);
  })();

  try {
    return await Promise.race([work, interrupted]);
  } catch (err) {
    await Bun.sleep(SIGNAL_GRACE_MS);
    throw op.signal.aborted ? op.signal.reason : err;
  } finally {
    await opened.tunnel?.stop();
    await Promise.race([work.catch(() => {}), Bun.sleep(STOP_TIMEOUT_MS)]);
    if (opened.label !== undefined) {
      await runRex(["-S", opened.label, "kill", session], "cleanup", AbortSignal.timeout(SESSION_KILL_TIMEOUT_MS)).catch(() => {});
    }
    dispose();
  }
}
