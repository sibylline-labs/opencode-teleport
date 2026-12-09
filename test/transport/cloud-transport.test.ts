import { describe, expect, test } from "bun:test";
import {
  generateLeaseId,
  isTeleportError,
  parseCommitSha,
  parseRunId,
  parseSessionId,
  TELEPORT_BUNDLE_VERSION,
  type TeleportBundleV1,
} from "../../src/core/index";
import { assertCloudGithubRemote, CloudTransport, type CloudFetch } from "../../src/transport/index";

const SHA_A = parseCommitSha("a".repeat(40));
const SHA_B = parseCommitSha("b".repeat(40));
const SESSION_ID = parseSessionId("ses_0123456789abcdef");
const RUN_ID = parseRunId("01JDEMRN000000000000000042");
const API_URL = "http://127.0.0.1:9876";
const BEARER = "sib_01JDEMRN000000000000000001_supersecrettokenvalue";

function sampleBundle(remoteUrl: string | null = "git@github.com:acme/demo.git"): TeleportBundleV1 {
  return {
    version: TELEPORT_BUNDLE_VERSION,
    repo: { remote_url: remoteUrl, branch: "feat/cloud", base_sha: SHA_A, head_sha: SHA_A },
    git_bundle: null,
    worktree_patch: "diff --git a/a.ts b/a.ts\n",
    staged_patch: "diff --git a/a.ts b/a.ts\n",
    unstaged_patch: "",
    untracked_archive: null,
    session: { info: { id: SESSION_ID }, messages: [{ id: "m1" }] },
    lease: { lease_id: generateLeaseId(), from_host: "laptop", issued_at: "2026-12-08T10:00:00.000Z" },
  };
}

describe("CloudTransport protocol, polling, pre-flight caps, and error mapping", () => {
  // admits: integration: proves CloudTransport polls push with identical lease_id body, omits staged/unstaged patches, validates github.com remote & 16 MiB cap, and maps Demeter error codes without leaking tokens
  test("polls teleport push with identical body until dat_token arrives and strips staged/unstaged patches", async () => {
    const bodies: string[] = [];
    let attempt = 0;

    const fakeFetch: CloudFetch = async (input, init) => {
      expect(String(input)).toBe(`${API_URL}/v1/demeter/runs/teleport`);
      expect(init?.redirect).toBe("manual");
      const headers = init?.headers as Record<string, string>;
      expect(headers["Authorization"]).toBe(`Bearer ${BEARER}`);
      bodies.push(String(init?.body));
      attempt += 1;

      if (attempt === 1) {
        return Response.json({
          run_id: RUN_ID,
          session_id: SESSION_ID,
          status: "queued",
          attach_url: `${API_URL}/v1/demeter/runs/${RUN_ID}/opencode`,
          dat_token: null,
          dat_expires_at: null,
        });
      }
      if (attempt === 2) {
        return Response.json({ code: "tenant_unavailable" }, { status: 503 });
      }
      return Response.json({
        run_id: RUN_ID,
        session_id: SESSION_ID,
        status: "running",
        attach_url: `${API_URL}/v1/demeter/runs/${RUN_ID}/opencode`,
        dat_token: "dat_01JDEMRN000000000000000001_ephemeraltoken",
        dat_expires_at: "2026-12-08T10:15:00.000Z",
      });
    };

    const transport = new CloudTransport({
      apiUrl: API_URL,
      bearerValue: BEARER,
      fetchFn: fakeFetch,
      sleepFn: async () => {},
      pollIntervalMs: 1,
    });

    const res = await transport.pushBundle(sampleBundle());
    expect(attempt).toBe(3);
    // Exact byte-identical body replayed across all retries (same lease_id)
    expect(bodies[0]).toBe(bodies[1]);
    expect(bodies[1]).toBe(bodies[2]);
    const decoded = JSON.parse(bodies[0]!) as Record<string, unknown>;
    expect("staged_patch" in decoded).toBe(false);
    expect("unstaged_patch" in decoded).toBe(false);

    expect(res.runId).toBe(RUN_ID);
    expect(res.attachPassword).toBe("dat_01JDEMRN000000000000000001_ephemeraltoken");
    expect(res.attachCommand).toEqual([
      "opencode",
      "--server",
      `${API_URL}/v1/demeter/runs/${RUN_ID}/opencode`,
      "--session",
      SESSION_ID,
    ]);
    // Password must NEVER appear in attachCommand argv
    expect(res.attachCommand.join(" ")).not.toContain("ephemeraltoken");
  });

  // admits: algorithmic: verifies github.com remote guard refuses non-GitHub and credential-bearing URLs and pre-flight enforces 16 MiB cap before network upload
  test("fails fast on non-github remotes and bundles over 16 MiB without making HTTP requests", async () => {
    expect(assertCloudGithubRemote("https://github.com/Acme/App.git")).toBe("acme/app");
    expect(assertCloudGithubRemote("ssh://git@github.com/acme/app")).toBe("acme/app");

    let fetchCalls = 0;
    const transport = new CloudTransport({
      apiUrl: API_URL,
      bearerValue: BEARER,
      fetchFn: async () => {
        fetchCalls += 1;
        return new Response("unexpected", { status: 500 });
      },
    });

    for (const badRemote of [null, "https://user:pass@github.com/acme/app.git", "https://gitlab.com/acme/app.git"]) {
      let err: unknown;
      try {
        await transport.pushBundle(sampleBundle(badRemote));
      } catch (e) {
        err = e;
      }
      expect(isTeleportError(err) && err.code === "invalid_bundle").toBe(true);
    }

    const hugeBundle: TeleportBundleV1 = {
      ...sampleBundle(),
      repo: { remote_url: "https://github.com/acme/demo.git", branch: "main", base_sha: SHA_A, head_sha: SHA_B },
      git_bundle: "A".repeat(17 * 1024 * 1024),
    };
    let sizeErr: unknown;
    try {
      await transport.pushBundle(hugeBundle);
    } catch (e) {
      sizeErr = e;
    }
    expect(isTeleportError(sizeErr) && sizeErr.code === "size_limit_exceeded").toBe(true);
    expect(fetchCalls).toBe(0);
  });

  // admits: boundary-io: verifies Demeter HTTP error codes map to exact TeleportErrorCode values, redirects are refused, and export polls until bundle arrives
  test("maps all Demeter problem responses cleanly and polls export until bundle is ready", async () => {
    const cases: readonly [number, Record<string, unknown>, string][] = [
      [401, { code: "invalid_token" }, "auth_required"],
      [402, { code: "entitlement_lapsed" }, "entitlement_required"],
      [403, { code: "human_required" }, "auth_failed"],
      [409, { code: "session_held" }, "lease_conflict"],
      [409, { code: "export_failed", reason: "capture_failed" }, "cloud_run_failed"],
      [413, { code: "bundle_too_large" }, "size_limit_exceeded"],
      [422, { code: "bundle_secret_found", part: "worktree_patch", rule: "github_pat" }, "secret_detected"],
      [400, { code: "bundle_invalid" }, "invalid_bundle"],
      [302, {}, "auth_origin_mismatch"],
    ];

    for (const [status, body, expectedCode] of cases) {
      const transport = new CloudTransport({
        apiUrl: API_URL,
        bearerValue: BEARER,
        fetchFn: async () =>
          status === 302
            ? new Response(null, { status: 302, headers: { location: "https://evil.example/" } })
            : Response.json(body, { status }),
        sleepFn: async () => {},
      });
      let caught: unknown;
      try {
        await transport.pushBundle(sampleBundle());
      } catch (e) {
        caught = e;
      }
      expect(isTeleportError(caught) && caught.code === expectedCode).toBe(true);
      expect(JSON.stringify(caught)).not.toContain(BEARER);
    }

    // Export polling: bundle=null -> 503 -> bundle ready
    let exportCalls = 0;
    const exportedBundle = sampleBundle();
    const transport = new CloudTransport({
      apiUrl: API_URL,
      bearerValue: BEARER,
      sleepFn: async () => {},
      pollIntervalMs: 1,
      fetchFn: async (input) => {
        expect(String(input)).toBe(`${API_URL}/v1/demeter/runs/${RUN_ID}/export`);
        exportCalls += 1;
        if (exportCalls === 1) return Response.json({ run_id: RUN_ID, status: "running", bundle: null });
        if (exportCalls === 2) return Response.json({ code: "unavailable" }, { status: 503 });
        return Response.json({ run_id: RUN_ID, status: "succeeded", bundle: exportedBundle });
      },
    });
    const pulled = await transport.pullByRunId(RUN_ID);
    expect(exportCalls).toBe(3);
    expect(pulled.session.info.id).toBe(SESSION_ID);
  });

  // admits: boundary-io: verifies cloud push continues polling through 'settling' teardown and surfaces model_not_allowed error_code naming the session's model once terminal
  test("polls through settling teardown and surfaces model_not_allowed error_code clearly", async () => {
    let attempts = 0;
    const transport = new CloudTransport({
      apiUrl: API_URL,
      bearerValue: BEARER,
      sleepFn: async () => {},
      pollIntervalMs: 1,
      fetchFn: async () => {
        attempts += 1;
        if (attempts === 1) {
          return Response.json({
            run_id: RUN_ID,
            session_id: SESSION_ID,
            status: "settling",
            attach_url: `${API_URL}/v1/demeter/runs/${RUN_ID}/opencode`,
            dat_token: null,
            dat_expires_at: null,
          });
        }
        return Response.json({
          run_id: RUN_ID,
          session_id: SESSION_ID,
          status: "failed",
          attach_url: `${API_URL}/v1/demeter/runs/${RUN_ID}/opencode`,
          dat_token: null,
          dat_expires_at: null,
          error_code: "model_not_allowed",
        });
      },
    });

    const bundle: TeleportBundleV1 = {
      ...sampleBundle(),
      session: {
        info: { id: SESSION_ID, model: { id: "llama3-local-only", providerID: "ollama" } },
        messages: [{ id: "m1" }],
      },
    };
    let caught: unknown;
    try {
      await transport.pushBundle(bundle);
    } catch (e) {
      caught = e;
    }
    expect(attempts).toBe(2);
    expect(isTeleportError(caught)).toBe(true);
    if (isTeleportError(caught)) {
      expect(caught.code).toBe("cloud_run_failed");
      expect(caught.details?.reason).toBe("model_not_allowed");
      expect(caught.message).toContain("ollama/llama3-local-only");
    }
  });
});
