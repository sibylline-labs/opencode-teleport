import { createServer } from "node:net";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { TeleportError, type SessionId, type TeleportBundleV1 } from "../core/index";
import { OpenCodeServerClient } from "../opencode/index";
import { ByoRpcTransport } from "./byo-rpc";
import { parseRexHostsList, type RexHostEntry, type RexHostsResult } from "./rex-hosts";
import type {
  PullBundleOptions,
  PushBundleOptions,
  PushBundleResult,
  RemoteStatusResult,
  RemoteTarget,
  TeleportTransport,
} from "./types";

export type { RexHostEntry, RexHostsResult };
export { parseRexHostsList };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface RemoteServiceJson {
  readonly url: string;
  readonly password?: string;
}

function parseRemoteServiceJson(raw: unknown, host: string): RemoteServiceJson {
  if (!isRecord(raw)) throw new TeleportError("transport_error", `Remote service.json on ${host} is not a JSON object.`);
  const url = raw["url"];
  if (typeof url !== "string" || url.trim().length === 0) {
    throw new TeleportError("transport_error", `Remote service.json on ${host}: missing or empty url field.`);
  }
  const password = typeof raw["password"] === "string" && raw["password"].length > 0 ? raw["password"] : undefined;
  return { url: url.trim(), ...(password !== undefined ? { password } : {}) };
}

function extractPort(url: string, host: string): number {
  try {
    const parsed = new URL(url);
    const port = Number.parseInt(parsed.port || (parsed.protocol === "https:" ? "443" : "80"), 10);
    if (!Number.isFinite(port) || port <= 0 || port > 65535) {
      throw new TeleportError("transport_error", `Remote service.json on ${host}: url port ${port} out of range.`);
    }
    return port;
  } catch (err) {
    if (err instanceof TeleportError) throw err;
    throw new TeleportError("transport_error", `Remote service.json on ${host}: could not parse url '${url}'.`);
  }
}

function allocateLocalPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close((err) => {
        if (err) return reject(err);
        if (addr === null || typeof addr === "string") return reject(new Error("unexpected address"));
        resolve(addr.port);
      });
    });
    srv.on("error", reject);
  });
}

export interface ByoRexTransportOptions {
  readonly spawnFn?: (argv: readonly string[]) => { kill(): void };
  readonly sleepFn?: (ms: number) => Promise<void>;
  readonly hostProbe?: (host: string) => Promise<void>;
  readonly listHostsFn?: () => Promise<unknown>;
  readonly readRemoteServiceFn?: (host: string) => Promise<unknown>;
  readonly allocPortFn?: () => Promise<number>;
  readonly waitForTunnelFn?: (tunnelUrl: string) => Promise<void>;
  readonly signalSetupFn?: (cleanup: () => void) => () => void;
  readonly rpcTransportFactory?: (tunnelUrl: string, password: string | undefined, directory: string) => ByoRpcTransport;
}

export class ByoRexTransport implements TeleportTransport {
  readonly kind = "rex" as const;
  private readonly target: RemoteTarget;
  private readonly options: ByoRexTransportOptions;

  constructor(target: RemoteTarget, options?: ByoRexTransportOptions) {
    if (target.rexHost === undefined || target.rexHost.trim().length === 0) {
      throw new TeleportError("config_missing", "Rex transport requires --rex-host <label>.");
    }
    this.target = target;
    this.options = options ?? {};
  }

  private get rexHost(): string {
    return this.target.rexHost!;
  }

  private async listHosts(): Promise<unknown> {
    if (this.options.listHostsFn) return this.options.listHostsFn();
    const proc = Bun.spawn(["rex", "hosts", "list", "--json"], { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (code !== 0) {
      throw new TeleportError("transport_error", `rex hosts list failed: ${stderr.trim() || code}`);
    }
    try {
      return JSON.parse(stdout);
    } catch {
      throw new TeleportError("transport_error", "rex hosts list --json returned non-JSON.");
    }
  }

  private async readRemoteService(): Promise<RemoteServiceJson> {
    if (this.options.readRemoteServiceFn) {
      return parseRemoteServiceJson(await this.options.readRemoteServiceFn(this.rexHost), this.rexHost);
    }
    const tmpDir = mkdtempSync(join(tmpdir(), "teleport-rex-"));
    const localPath = join(tmpDir, "service.json");
    try {
      const remote = `${this.rexHost}:~/.local/state/opencode/service.json`;
      const proc = Bun.spawn(["rex", "cp", remote, localPath], { stdout: "pipe", stderr: "pipe" });
      const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
      if (code !== 0) {
        throw new TeleportError(
          "transport_error",
          `Could not read service.json from ${this.rexHost}: ${stderr.trim() || code}. Is opencode serve --service running there?`,
        );
      }
      const { readFileSync } = await import("node:fs");
      const raw = JSON.parse(readFileSync(localPath, "utf8"));
      return parseRemoteServiceJson(raw, this.rexHost);
    } finally {
      try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  private async probeHost(): Promise<void> {
    if (this.options.hostProbe) return this.options.hostProbe(this.rexHost);
    // Validate label against known hosts (skip for raw addresses containing ":")
    if (!this.rexHost.includes(":")) {
      const hostsRaw = await this.listHosts();
      const { hosts } = parseRexHostsList(hostsRaw);
      const known = hosts.map((h) => h.label);
      if (!known.includes(this.rexHost)) {
        const list = known.length > 0 ? known.join(", ") : "(none)";
        throw new TeleportError("transport_error", `Rex host '${this.rexHost}' not found. Known hosts: ${list}`);
      }
    }
    const proc = Bun.spawn(["rex", "hosts", "check", this.rexHost, "--json"], { stdout: "pipe", stderr: "pipe" });
    const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    if (code !== 0) {
      throw new TeleportError(
        "transport_error",
        `Rex host '${this.rexHost}' is not reachable: ${stderr.trim() || code}`,
      );
    }
  }

  private spawnTunnel(localPort: number, remotePort: number): { kill(): void } {
    const argv = ["rex", "-S", this.rexHost, "forward", "new", "-L", `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`] as const;
    if (this.options.spawnFn) {
      return this.options.spawnFn(argv);
    }
    const proc = Bun.spawn(argv as unknown as string[], { stdout: "ignore", stderr: "ignore" });
    return { kill: () => { try { proc.kill(); } catch { /* ignore */ } } };
  }

  private async pollTunnelReady(tunnelUrl: string): Promise<void> {
    if (this.options.waitForTunnelFn) return this.options.waitForTunnelFn(tunnelUrl);
    const sleep = this.options.sleepFn ?? ((ms: number) => Bun.sleep(ms));
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${tunnelUrl}/health`, { signal: AbortSignal.timeout(500) });
        if (res.status < 500) return;
      } catch { /* not ready yet */ }
      await sleep(50);
    }
    throw new TeleportError("transport_error", `Tunnel at ${tunnelUrl} did not become ready within 4s.`);
  }

  private async withTunnel<T>(
    fn: (tunnelUrl: string, password: string | undefined) => Promise<T>,
  ): Promise<T> {
    await this.probeHost();
    const service = await this.readRemoteService();
    const remotePort = extractPort(service.url, this.rexHost);
    const allocPort = this.options.allocPortFn ?? allocateLocalPort;
    const localPort = await allocPort();
    const tunnel = this.spawnTunnel(localPort, remotePort);
    const tunnelUrl = `http://127.0.0.1:${localPort}`;
    const signalSetup = this.options.signalSetupFn ?? ((cleanup: () => void) => {
      process.on("SIGINT", cleanup);
      process.on("SIGTERM", cleanup);
      return () => { process.off("SIGINT", cleanup); process.off("SIGTERM", cleanup); };
    });
    const cleanup = (): void => { try { tunnel.kill(); } catch { /* ignore */ } };
    const removeSignalHandlers = signalSetup(cleanup);
    try {
      await this.pollTunnelReady(tunnelUrl);
      return await fn(tunnelUrl, service.password);
    } finally {
      try { tunnel.kill(); } catch { /* ignore */ }
      try { removeSignalHandlers(); } catch { /* ignore */ }
    }
  }

  private makeRpcTransport(tunnelUrl: string, password: string | undefined): ByoRpcTransport {
    if (this.options.rpcTransportFactory) {
      return this.options.rpcTransportFactory(tunnelUrl, password, this.target.directory);
    }
    const client = new OpenCodeServerClient({
      url: tunnelUrl,
      ...(password !== undefined ? { password } : {}),
    });
    return new ByoRpcTransport(
      { url: tunnelUrl, directory: this.target.directory, transport: "rpc" },
      client,
    );
  }

  async pushBundle(bundle: TeleportBundleV1, options?: PushBundleOptions): Promise<PushBundleResult> {
    if (this.target.directory.trim().length === 0) {
      throw new TeleportError("config_missing", "Rex push requires --remote-dir <path>.");
    }
    return this.withTunnel(async (tunnelUrl, password) => {
      const rpc = this.makeRpcTransport(tunnelUrl, password);
      const result = await rpc.pushBundle(bundle, options);
      return { ...result, transport: "rex" };
    });
  }

  async pullBundle(sessionId: SessionId, options?: PullBundleOptions): Promise<TeleportBundleV1> {
    return this.withTunnel((tunnelUrl, password) => {
      const rpc = this.makeRpcTransport(tunnelUrl, password);
      return rpc.pullBundle(sessionId, options);
    });
  }

  async remoteStatus(): Promise<RemoteStatusResult> {
    return this.withTunnel((tunnelUrl, password) => {
      const rpc = this.makeRpcTransport(tunnelUrl, password);
      return rpc.remoteStatus();
    });
  }
}
