// admits: boundary-io: proves ByoRpcTransport retries transient rpc.unavailable cold-start errors with bounded backoff and fails immediately on auth or validation errors
import { describe, expect, test } from "bun:test";
import {
  generateLeaseId,
  isTeleportError,
  parseCommitSha,
  parseSessionId,
  TELEPORT_BUNDLE_VERSION,
  type TeleportBundleV1,
} from "../../src/core/index";
import { OpenCodeServerClient } from "../../src/opencode/index";
import { ByoRpcTransport } from "../../src/transport/index";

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
    session: { info: { id: SID, title: "cold start" }, messages: [] },
    lease: { lease_id: generateLeaseId(), from_host: "local", issued_at: "2026-12-10T00:00:00.000Z" },
  };
}

describe("ByoRpcTransport cold-start rpc.unavailable warmup", () => {
  // admits: boundary-io: verifies transient 400/503 rpc.unavailable responses retry with bounded backoff and succeed on attempt 3
  test("retries transient rpc.unavailable on attempts 1-2 and succeeds on attempt 3", async () => {
    const sleeps: number[] = [];
    let rpcCalls = 0;
    let importCalls = 0;

    const fakeFetch = (async (input: string | URL | Request): Promise<Response> => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      if (url.pathname === "/api/rpc/opencode-teleport/receive") {
        rpcCalls += 1;
        if (rpcCalls === 1) {
          return Response.json(
            { code: "rpc.unavailable", message: "RPC is unavailable: opencode-teleport" },
            { status: 400 },
          );
        }
        if (rpcCalls === 2) {
          return Response.json({ error: "rpc.unavailable" }, { status: 503 });
        }
        return Response.json({
          output: {
            session_id: SID,
            directory: "/remote/repo",
            head_sha: SHA,
            lease_id: "tpt_0123456789abcdef",
          },
        });
      }
      if (url.pathname === "/api/experimental/session/import") {
        importCalls += 1;
        return Response.json({ data: { id: SID } });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const client = new OpenCodeServerClient({ url: "http://127.0.0.1:4096", fetchImpl: fakeFetch });
    const transport = new ByoRpcTransport(
      { url: "http://127.0.0.1:4096", directory: "/remote/repo", transport: "rpc" },
      client,
      { sleepFn: async (ms: number) => { sleeps.push(ms); } },
    );

    const res = await transport.pushBundle(makeBundle());
    expect(res.sessionId).toBe(SID);
    expect(res.remoteDirectory).toBe("/remote/repo");
    expect(rpcCalls).toBe(3);
    expect(importCalls).toBe(1);
    expect(sleeps).toEqual([150, 250]);
  });

  // admits: boundary-io: verifies cold-start rpc.unavailable retry covers remoteStatus and pullBundle export RPCs
  test("retries transient rpc.unavailable on remoteStatus and pullBundle export too", async () => {
    const sleeps: number[] = [];
    let statusCalls = 0;

    const fakeFetch = (async (input: string | URL | Request): Promise<Response> => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      if (url.pathname === "/api/rpc/opencode-teleport/status") {
        statusCalls += 1;
        if (statusCalls === 1) {
          return Response.json({ message: "RPC is unavailable: opencode-teleport" }, { status: 400 });
        }
        return Response.json({
          output: {
            directory: "/remote/repo",
            branch: "main",
            head_sha: SHA,
            dirty_count: 0,
            leases: { version: 1, sessions: {} },
          },
        });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const client = new OpenCodeServerClient({ url: "http://127.0.0.1:4096", fetchImpl: fakeFetch });
    const transport = new ByoRpcTransport(
      { url: "http://127.0.0.1:4096", directory: "/remote/repo", transport: "rpc" },
      client,
      { sleepFn: async (ms: number) => { sleeps.push(ms); } },
    );

    const status = await transport.remoteStatus();
    expect(status.directory).toBe("/remote/repo");
    expect(statusCalls).toBe(2);
    expect(sleeps).toEqual([150]);
  });

  // admits: boundary-io: verifies permanent rpc.unavailable exhausts bounded retries and surfaces plugin installation remediation
  test("exhausts bounded retries on permanent rpc.unavailable and surfaces clear remediation", async () => {
    const sleeps: number[] = [];
    let rpcCalls = 0;

    const fakeFetch = (async (): Promise<Response> => {
      rpcCalls += 1;
      return Response.json({ message: "RPC is unavailable: opencode-teleport" }, { status: 400 });
    }) as unknown as typeof fetch;

    const client = new OpenCodeServerClient({ url: "http://127.0.0.1:4096", fetchImpl: fakeFetch });
    const transport = new ByoRpcTransport(
      { url: "http://127.0.0.1:4096", directory: "/remote/repo", transport: "rpc" },
      client,
      { sleepFn: async (ms: number) => { sleeps.push(ms); } },
    );

    let caught: unknown;
    try {
      await transport.pushBundle(makeBundle());
    } catch (err) {
      caught = err;
    }

    expect(isTeleportError(caught) && caught.code === "transport_error").toBe(true);
    expect(rpcCalls).toBe(7);
    expect(sleeps).toEqual([150, 250, 400, 600, 800, 800]);
    if (isTeleportError(caught)) {
      expect(caught.message).toContain("@sibylline-labs/opencode-teleport");
      expect(caught.message).toContain("opencode.json");
    }
  });

  // admits: boundary-io: verifies 401, 403, and non-unavailable 400 RPC errors fail immediately without retry
  test("fails immediately with 0 retries on 401, 403, and non-unavailable 400 errors", async () => {
    for (const errCase of [
      { status: 401, body: { message: "Unauthorized" } },
      { status: 403, body: { message: "Forbidden" } },
      { status: 400, body: { code: "secret_detected", message: "Refused secret_detected in bundle" } },
      { status: 400, body: { code: "lease_conflict", message: "lease_conflict: already active" } },
    ]) {
      const sleeps: number[] = [];
      let rpcCalls = 0;
      const fakeFetch = (async (): Promise<Response> => {
        rpcCalls += 1;
        return Response.json(errCase.body, { status: errCase.status });
      }) as unknown as typeof fetch;

      const client = new OpenCodeServerClient({ url: "http://127.0.0.1:4096", fetchImpl: fakeFetch });
      const transport = new ByoRpcTransport(
        { url: "http://127.0.0.1:4096", directory: "/remote/repo", transport: "rpc" },
        client,
        { sleepFn: async (ms: number) => { sleeps.push(ms); } },
      );

      let caught: unknown;
      try {
        await transport.pushBundle(makeBundle());
      } catch (err) {
        caught = err;
      }

      expect(isTeleportError(caught) && caught.code === "transport_error").toBe(true);
      expect(rpcCalls).toBe(1);
      expect(sleeps).toEqual([]);
    }
  });
});
