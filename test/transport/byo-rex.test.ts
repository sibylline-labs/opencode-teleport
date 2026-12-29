// admits: boundary-io: pins rex hosts list JSON parsing (flat and nested formats), directory validation, tunnel HTTP-polling readiness, SIGINT/SIGTERM cleanup, label validation, service.json discovery, and push/pull delegation to ByoRpcTransport via stub doubles
import { describe, expect, test } from "bun:test";
import {
  generateLeaseId,
  isTeleportError,
  parseCommitSha,
  parseSessionId,
  TELEPORT_BUNDLE_VERSION,
  type TeleportBundleV1,
} from "../../src/core/index";
import { ByoRpcTransport } from "../../src/transport/byo-rpc";
import { ByoRexTransport, parseRexHostsList } from "../../src/transport/index";
import { OpenCodeServerClient } from "../../src/opencode/index";

const SID = parseSessionId("ses_0123456789abcdef");
const SHA = parseCommitSha("a".repeat(40));

function makeBundle(): TeleportBundleV1 {
  return {
    version: TELEPORT_BUNDLE_VERSION,
    repo: { remote_url: null, branch: "main", base_sha: SHA, head_sha: SHA },
    git_bundle: null,
    worktree_patch: "",
    staged_patch: "",
    unstaged_patch: "",
    untracked_archive: null,
    session: { info: { id: SID, title: "rex test" }, messages: [] },
    lease: { lease_id: generateLeaseId(), from_host: "local", issued_at: "2026-12-29T00:00:00.000Z" },
  };
}

function makeRpcFetch(sessionId = SID, headSha = SHA): typeof fetch {
  return (async (input: string | URL | Request): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    if (url.pathname === "/api/rpc/opencode-teleport/receive") {
      return Response.json({
        output: { session_id: sessionId, directory: "/remote/repo", head_sha: headSha, lease_id: "tpt_0123456789abcdef" },
      });
    }
    if (url.pathname === "/api/experimental/session/import") {
      return Response.json({ data: { id: sessionId } });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
}

function makeRpcTransportStub(fakeFetch: typeof fetch): (url: string, pw: string | undefined, dir: string) => ByoRpcTransport {
  return (url, pw, dir) => {
    const client = new OpenCodeServerClient({ url, ...(pw ? { password: pw } : {}), fetchImpl: fakeFetch });
    return new ByoRpcTransport({ url, directory: dir, transport: "rpc" }, client);
  };
}

// --- parseRexHostsList ---

describe("parseRexHostsList", () => {
  // admits: boundary-io: JSON parser rejects structural variants that would silently succeed and pass wrong data
  test("parses canonical hosts list JSON with one remote host (flat format)", () => {
    const raw = {
      home: { label: "", endpoint: "unix:///Users/x/rex/server.sock", this_machine: true, reached: true },
      hosts: [{ label: "m1", endpoint: "tcp://10.100.0.2:2222", reached: true }],
      warnings: [],
    };
    const result = parseRexHostsList(raw);
    expect(result.home.endpoint).toBe("unix:///Users/x/rex/server.sock");
    expect(result.hosts).toHaveLength(1);
    expect(result.hosts[0]!.label).toBe("m1");
    expect(result.hosts[0]!.reached).toBe(true);
  });

  // admits: boundary-io: real rex 1.0.1 wraps each entry as {"host":{label,...}} — parser must unwrap the nested format
  test("parses nested rex 1.0.1 format where label is under host key", () => {
    const raw = {
      home: { label: "", endpoint: "unix:///Users/x/rex/server.sock" },
      hosts: [{ host: { label: "m1", endpoint: "tcp://10.100.0.2:2222", reached: true } }],
      warnings: [],
    };
    const result = parseRexHostsList(raw);
    expect(result.hosts).toHaveLength(1);
    expect(result.hosts[0]!.label).toBe("m1");
    expect(result.hosts[0]!.reached).toBe(true);
  });

  // admits: boundary-io: parser must accept empty hosts (this machine only) without throwing
  test("parses empty hosts list without throwing", () => {
    const raw = { home: { label: "", endpoint: "unix:///Users/x/rex/server.sock" }, hosts: [], warnings: [] };
    const result = parseRexHostsList(raw);
    expect(result.hosts).toHaveLength(0);
  });

  // admits: boundary-io: non-object input (e.g. empty string from failed rex call) must throw not silently succeed
  test("throws transport_error on non-object input", () => {
    let err: unknown;
    try { parseRexHostsList("not-an-object"); } catch (e) { err = e; }
    expect(isTeleportError(err)).toBe(true);
    if (isTeleportError(err)) expect(err.code).toBe("transport_error");
  });

  // admits: boundary-io: hosts:string must throw so caller gets an actionable error not a silent type coercion
  test("throws transport_error when hosts is not an array", () => {
    const raw = { home: { label: "", endpoint: "unix:///Users/x/rex/server.sock" }, hosts: "wrong", warnings: [] };
    let err: unknown;
    try { parseRexHostsList(raw); } catch (e) { err = e; }
    expect(isTeleportError(err)).toBe(true);
  });

  // admits: boundary-io: missing label means the caller cannot select a host by name
  test("throws transport_error when a host entry lacks label", () => {
    const raw = {
      home: { label: "", endpoint: "unix:///Users/x/rex/server.sock" },
      hosts: [{ endpoint: "tcp://10.0.0.1:1234" }],
      warnings: [],
    };
    let err: unknown;
    try { parseRexHostsList(raw); } catch (e) { err = e; }
    expect(isTeleportError(err)).toBe(true);
  });
});

// --- ByoRexTransport constructor ---

describe("ByoRexTransport constructor", () => {
  // admits: boundary-io: construction without rexHost would result in a silent failure at tunnel-open time
  test("throws config_missing when rexHost is absent", () => {
    let err: unknown;
    try { new ByoRexTransport({ url: "", directory: "/repo", transport: "rex" }); } catch (e) { err = e; }
    expect(isTeleportError(err)).toBe(true);
    if (isTeleportError(err)) expect(err.code).toBe("config_missing");
  });

  // admits: boundary-io: whitespace-only rexHost would pass to rex -S as an empty argument
  test("throws config_missing when rexHost is whitespace only", () => {
    let err: unknown;
    try { new ByoRexTransport({ url: "", directory: "/repo", transport: "rex", rexHost: "  " }); } catch (e) { err = e; }
    expect(isTeleportError(err)).toBe(true);
    if (isTeleportError(err)) expect(err.code).toBe("config_missing");
  });
});

// --- directory validation (item 2) ---

describe("ByoRexTransport directory validation", () => {
  // admits: boundary-io: empty directory on push reaches the remote with no path; materialisation silently writes to cwd or fails non-obviously
  test("pushBundle with empty directory throws config_missing before opening any tunnel", async () => {
    let tunnelSpawned = false;
    const transport = new ByoRexTransport(
      { url: "", directory: "", transport: "rex", rexHost: "m1" },
      {
        hostProbe: async () => {},
        spawnFn: () => { tunnelSpawned = true; return { kill: () => {} }; },
        waitForTunnelFn: async () => {},
      },
    );
    let err: unknown;
    try { await transport.pushBundle(makeBundle()); } catch (e) { err = e; }
    expect(isTeleportError(err)).toBe(true);
    if (isTeleportError(err)) expect(err.code).toBe("config_missing");
    expect(tunnelSpawned).toBe(false);
  });

  // admits: boundary-io: pullBundle with empty directory must not throw config_missing; pull recovers directory from the remote lease
  test("pullBundle does not throw config_missing for empty directory", async () => {
    const transport = new ByoRexTransport(
      { url: "", directory: "", transport: "rex", rexHost: "m1" },
      {
        hostProbe: async () => {},
        readRemoteServiceFn: async () => ({ url: "http://127.0.0.1:4096" }),
        allocPortFn: async () => 15010,
        spawnFn: () => ({ kill: () => {} }),
        waitForTunnelFn: async () => {},
        rpcTransportFactory: makeRpcTransportStub(makeRpcFetch()),
      },
    );
    let err: unknown;
    try { await transport.pullBundle(SID); } catch (e) { err = e; }
    if (isTeleportError(err)) expect(err.code).not.toBe("config_missing");
  });
});

// --- SIGINT/SIGTERM cleanup (item 4) ---

describe("ByoRexTransport signal handling", () => {
  // admits: boundary-io: signal handlers must be registered before the first await inside the tunnel body and removed in finally even on error
  test("withTunnel registers signal handler and removes it in finally after success", async () => {
    let handlerRegistered = false;
    let handlerRemoved = false;

    const transport = new ByoRexTransport(
      { url: "", directory: "/remote/repo", transport: "rex", rexHost: "m1" },
      {
        hostProbe: async () => {},
        readRemoteServiceFn: async () => ({ url: "http://127.0.0.1:4096" }),
        allocPortFn: async () => 15011,
        spawnFn: () => ({ kill: () => {} }),
        waitForTunnelFn: async () => {},
        signalSetupFn: (_cleanup) => {
          handlerRegistered = true;
          return () => { handlerRemoved = true; };
        },
        rpcTransportFactory: makeRpcTransportStub(makeRpcFetch()),
      },
    );

    await transport.pushBundle(makeBundle());
    expect(handlerRegistered).toBe(true);
    expect(handlerRemoved).toBe(true);
  });

  // admits: boundary-io: cleanup must kill the tunnel child when the signal fires mid-operation
  test("cleanup called during tunnel body kills the tunnel", async () => {
    let tunnelKilled = false;
    let registeredCleanup: (() => void) | undefined;

    const transport = new ByoRexTransport(
      { url: "", directory: "/remote/repo", transport: "rex", rexHost: "m1" },
      {
        hostProbe: async () => {},
        readRemoteServiceFn: async () => ({ url: "http://127.0.0.1:4096" }),
        allocPortFn: async () => 15012,
        spawnFn: () => ({ kill: () => { tunnelKilled = true; } }),
        waitForTunnelFn: async () => {
          registeredCleanup?.();
        },
        signalSetupFn: (cleanup) => {
          registeredCleanup = cleanup;
          return () => {};
        },
        rpcTransportFactory: makeRpcTransportStub(makeRpcFetch()),
      },
    );

    await transport.pushBundle(makeBundle());
    expect(tunnelKilled).toBe(true);
  });
});

// --- Tunnel HTTP polling readiness (item 3) ---

describe("ByoRexTransport tunnel readiness", () => {
  // admits: boundary-io: waitForTunnelFn is called with the tunnel url so callers can substitute HTTP polling in tests
  test("withTunnel calls waitForTunnelFn with tunnel url before RPC", async () => {
    let polledUrl: string | undefined;

    const transport = new ByoRexTransport(
      { url: "", directory: "/remote/repo", transport: "rex", rexHost: "m1" },
      {
        hostProbe: async () => {},
        readRemoteServiceFn: async () => ({ url: "http://127.0.0.1:4096" }),
        allocPortFn: async () => 15013,
        spawnFn: () => ({ kill: () => {} }),
        waitForTunnelFn: async (url) => { polledUrl = url; },
        signalSetupFn: (_c) => () => {},
        rpcTransportFactory: makeRpcTransportStub(makeRpcFetch()),
      },
    );

    await transport.pushBundle(makeBundle());
    expect(polledUrl).toBe("http://127.0.0.1:15013");
  });

  // admits: boundary-io: if waitForTunnelFn throws the tunnel must still be killed
  test("withTunnel kills tunnel when waitForTunnelFn throws", async () => {
    let tunnelKilled = false;

    const transport = new ByoRexTransport(
      { url: "", directory: "/remote/repo", transport: "rex", rexHost: "m1" },
      {
        hostProbe: async () => {},
        readRemoteServiceFn: async () => ({ url: "http://127.0.0.1:4096" }),
        allocPortFn: async () => 15014,
        spawnFn: () => ({ kill: () => { tunnelKilled = true; } }),
        waitForTunnelFn: async () => { throw new Error("timeout"); },
        signalSetupFn: (_c) => () => {},
      },
    );

    await expect(transport.pushBundle(makeBundle())).rejects.toThrow("timeout");
    expect(tunnelKilled).toBe(true);
  });
});

// --- pushBundle tunnel lifecycle ---

describe("ByoRexTransport tunnel lifecycle", () => {
  // admits: boundary-io: proves tunnel is spawned with -S m1 forward new, used for RPC push, and killed via kill() on success
  test("pushBundle: probes host, opens tunnel with rex -S <host> forward new, delegates push, and kills tunnel", async () => {
    let hostProbed = false;
    let remoteServiceRead = false;
    const tunnelArgSets: Array<readonly string[]> = [];
    let tunnelKilled = false;

    const transport = new ByoRexTransport(
      { url: "", directory: "/remote/repo", transport: "rex", rexHost: "m1" },
      {
        hostProbe: async () => { hostProbed = true; },
        readRemoteServiceFn: async () => {
          remoteServiceRead = true;
          return { url: "http://127.0.0.1:4096", password: "s3cr3t" };
        },
        allocPortFn: async () => 15000,
        spawnFn: (argv) => {
          tunnelArgSets.push(argv);
          return { kill: () => { tunnelKilled = true; } };
        },
        waitForTunnelFn: async () => {},
        signalSetupFn: (_c) => () => {},
        rpcTransportFactory: makeRpcTransportStub(makeRpcFetch()),
      },
    );

    const result = await transport.pushBundle(makeBundle());

    expect(hostProbed).toBe(true);
    expect(remoteServiceRead).toBe(true);
    expect(tunnelArgSets).toHaveLength(1);
    const args = tunnelArgSets[0]!;
    expect(args).toContain("rex");
    expect(args).toContain("-S");
    expect(args).toContain("m1");
    expect(args).toContain("forward");
    expect(args).toContain("new");
    expect(args.some((a) => a.includes("15000") && a.includes("4096"))).toBe(true);
    expect(tunnelKilled).toBe(true);
    expect(result.transport).toBe("rex");
    expect(result.sessionId).toBe(SID);
  });

  // admits: boundary-io: service.json read failure must kill any already-opened tunnel and propagate the error
  test("pullBundle: kills tunnel even when RPC pull throws", async () => {
    let tunnelKilled = false;

    const failFetch = (async (): Promise<Response> => new Response("error", { status: 500 })) as unknown as typeof fetch;

    const transport = new ByoRexTransport(
      { url: "", directory: "/remote/repo", transport: "rex", rexHost: "m1" },
      {
        hostProbe: async () => {},
        readRemoteServiceFn: async () => ({ url: "http://127.0.0.1:4096" }),
        allocPortFn: async () => 15001,
        spawnFn: () => ({ kill: () => { tunnelKilled = true; } }),
        waitForTunnelFn: async () => {},
        signalSetupFn: (_c) => () => {},
        rpcTransportFactory: makeRpcTransportStub(failFetch),
      },
    );

    await expect(transport.pullBundle(SID)).rejects.toThrow();
    expect(tunnelKilled).toBe(true);
  });

  // admits: boundary-io: unreachable host (hostProbe throws) must not open a tunnel
  test("remoteStatus: unreachable host surfaces transport_error without spawning tunnel", async () => {
    let tunnelSpawned = false;

    const transport = new ByoRexTransport(
      { url: "", directory: "/remote/repo", transport: "rex", rexHost: "m1" },
      {
        hostProbe: async () => { throw new Error("connection refused"); },
        readRemoteServiceFn: async () => { throw new Error("should not reach"); },
        allocPortFn: async () => 15002,
        spawnFn: () => { tunnelSpawned = true; return { kill: () => {} }; },
        waitForTunnelFn: async () => {},
      },
    );

    await expect(transport.remoteStatus()).rejects.toThrow("connection refused");
    expect(tunnelSpawned).toBe(false);
  });
});

// --- label validation (item 5) ---

describe("ByoRexTransport label validation", () => {
  // admits: boundary-io: unknown label must throw transport_error before opening tunnel; known hosts listed in message
  test("probeHost throws transport_error when label is not in known hosts", async () => {
    let err: unknown;

    const transport = new ByoRexTransport(
      { url: "", directory: "/remote/repo", transport: "rex", rexHost: "unknown-machine" },
      {
        listHostsFn: async () => ({
          home: { label: "", endpoint: "unix:///sock" },
          hosts: [{ host: { label: "m1", endpoint: "tcp://10.0.0.1:2222" } }],
          warnings: [],
        }),
        readRemoteServiceFn: async () => { throw new Error("should not reach"); },
        allocPortFn: async () => 15020,
        spawnFn: () => { throw new Error("should not spawn"); },
        waitForTunnelFn: async () => {},
      },
    );

    try { await transport.remoteStatus(); } catch (e) { err = e; }
    expect(isTeleportError(err)).toBe(true);
    if (isTeleportError(err)) {
      expect(err.code).toBe("transport_error");
      expect(err.message).toContain("m1");
    }
  });

  // admits: boundary-io: raw addresses (containing ":") skip label validation and attempt the connection directly
  test("probeHost skips label validation for raw address with colon", async () => {
    let listHostsCalled = false;

    const transport = new ByoRexTransport(
      { url: "", directory: "/remote/repo", transport: "rex", rexHost: "10.0.0.1:2222" },
      {
        listHostsFn: async () => { listHostsCalled = true; return { home: { endpoint: "x" }, hosts: [], warnings: [] }; },
        hostProbe: async () => {},
        readRemoteServiceFn: async () => ({ url: "http://127.0.0.1:4096" }),
        allocPortFn: async () => 15021,
        spawnFn: () => ({ kill: () => {} }),
        waitForTunnelFn: async () => {},
        rpcTransportFactory: makeRpcTransportStub(makeRpcFetch()),
      },
    );

    await transport.pushBundle(makeBundle());
    expect(listHostsCalled).toBe(false);
  });
});
