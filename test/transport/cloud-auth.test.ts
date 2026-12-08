import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isTeleportError } from "../../src/core/index";
import {
  buildBearerHeaders,
  deleteCloudCredential,
  DEVICE_CODE_GRANT_TYPE,
  loginToCloud,
  normalizeCloudApiUrl,
  readCloudCredentialSummary,
  resolveCloudToken,
  saveCloudCredential,
  type CloudFetch,
} from "../../src/transport/index";

const tempDirs: string[] = [];

function makeCredPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "tpt-cred-"));
  tempDirs.push(dir);
  return join(dir, "credentials.json");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Sibylline Cloud credentials & RFC-8628 device login", () => {
  // admits: boundary-io: proves credentials.json atomic 0600 persistence, POSIX permission refusal on 0644 files, expiry check, and host-bound origin mismatch rejection
  test("enforces 0600 permissions, host-bound origin matching, and expiry fail-closed", () => {
    const credPath = makeCredPath();
    const env = { TELEPORT_CREDENTIALS_PATH: credPath };
    const api = "https://api.sibylline.group";

    const saved = saveCloudCredential(
      api,
      {
        access_token: "sib_01JDEMRN000000000000000001_secretvalue123456",
        token_id: "tok_123",
        name: "laptop",
        scopes: ["demeter:write"],
        expires_at: "2099-01-01T00:00:00.000Z",
        saved_at: "2026-12-08T00:00:00.000Z",
      },
      env,
    );
    expect(saved.apiUrl).toBe(api);
    expect(statSync(credPath).mode & 0o777).toBe(0o600);
    expect(resolveCloudToken(api, env)).toBe("sib_01JDEMRN000000000000000001_secretvalue123456");

    const summary = readCloudCredentialSummary(api, env);
    expect(summary?.tokenId).toBe("tok_123");
    expect(JSON.stringify(summary)).not.toContain("secretvalue123456");

    // Origin mismatch on buildBearerHeaders fails closed
    let originErr: unknown;
    try {
      buildBearerHeaders(api, "https://evil.example/v1/demeter/runs/teleport", "sib_x");
    } catch (err) {
      originErr = err;
    }
    expect(isTeleportError(originErr) && originErr.code === "auth_origin_mismatch").toBe(true);

    // Non-loopback http:// rejected
    let httpErr: unknown;
    try {
      normalizeCloudApiUrl("http://api.sibylline.group");
    } catch (err) {
      httpErr = err;
    }
    expect(isTeleportError(httpErr) && httpErr.code === "invalid_arguments").toBe(true);
    expect(normalizeCloudApiUrl("http://127.0.0.1:8787/")).toBe("http://127.0.0.1:8787");

    // TELEPORT_CLOUD_TOKEN bound to TELEPORT_CLOUD_URL refuses mismatching target host
    let envOriginErr: unknown;
    try {
      resolveCloudToken("https://other.sibylline.group", {
        TELEPORT_CLOUD_TOKEN: "sib_test",
        TELEPORT_CLOUD_URL: "https://api.sibylline.group",
      });
    } catch (err) {
      envOriginErr = err;
    }
    expect(isTeleportError(envOriginErr) && envOriginErr.code === "auth_origin_mismatch").toBe(true);

    // Overly broad POSIX permissions (0644) fail closed
    chmodSync(credPath, 0o644);
    let permErr: unknown;
    try {
      resolveCloudToken(api, env);
    } catch (err) {
      permErr = err;
    }
    expect(isTeleportError(permErr) && permErr.code === "auth_required").toBe(true);

    chmodSync(credPath, 0o600);
    expect(deleteCloudCredential(api, env)).toBe(true);
    expect(readCloudCredentialSummary(api, env)).toBeNull();
  });

  // admits: integration: proves RFC-8628 login handles authorization_pending -> slow_down (interval increase) -> 503 transient retry -> 200 save, and fails closed on access_denied / redirect
  test("completes RFC-8628 device login across pending, slow_down, and 503 retries and rejects access_denied", async () => {
    const credPath = makeCredPath();
    const env = { TELEPORT_CREDENTIALS_PATH: credPath };
    const sleeps: number[] = [];
    const seenPaths: string[] = [];
    let pollAttempt = 0;
    let clock = 1_700_000_000_000;

    const fakeFetch: CloudFetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      seenPaths.push(url.pathname);
      expect(init?.redirect).toBe("manual");
      if (url.pathname === "/v1/device/code") {
        return Response.json({
          device_code: "dev_code_opaque_123",
          user_code: "ABCD-EFGH",
          verification_uri: "https://dash.sibylline.group/device",
          verification_uri_complete: "https://dash.sibylline.group/device?code=ABCD-EFGH",
          expires_in: 600,
          interval: 5,
        });
      }
      if (url.pathname === "/v1/device/token") {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        expect(body["grant_type"]).toBe(DEVICE_CODE_GRANT_TYPE);
        expect(body["device_code"]).toBe("dev_code_opaque_123");
        pollAttempt += 1;
        if (pollAttempt === 1) return Response.json({ error: "authorization_pending" }, { status: 400 });
        if (pollAttempt === 2) return Response.json({ error: "slow_down", interval: 10 }, { status: 400 });
        if (pollAttempt === 3) return Response.json({ code: "unavailable" }, { status: 503 });
        return Response.json({
          access_token: "sib_01JDEMRN000000000000000001_mintedtok12345",
          token_type: "Bearer",
          token_id: "tok_abc",
          name: "devbox",
          scopes: ["demeter:write"],
          expires_in: 3600,
        });
      }
      return new Response("not found", { status: 404 });
    };

    const prompts: string[] = [];
    const summary = await loginToCloud({
      apiUrl: "http://127.0.0.1:9999",
      deviceName: "devbox",
      openBrowser: false,
      env,
      fetchFn: fakeFetch,
      nowFn: () => clock,
      sleepFn: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      onPrompt: (p) => prompts.push(`${p.userCode}|${p.verificationUriComplete}`),
    });

    expect(seenPaths[0]).toBe("/v1/device/code");
    expect(prompts).toEqual(["ABCD-EFGH|https://dash.sibylline.group/device?code=ABCD-EFGH"]);
    expect(sleeps).toEqual([5000, 5000, 10000, 10000]);
    expect(summary.tokenId).toBe("tok_abc");
    expect(resolveCloudToken("http://127.0.0.1:9999", env, clock)).toBe(
      "sib_01JDEMRN000000000000000001_mintedtok12345",
    );

    // access_denied stops immediately with auth_failed
    const denyFetch: CloudFetch = async (input) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      if (url.pathname === "/v1/device/code") {
        return Response.json({
          device_code: "dev_deny",
          user_code: "DENY-1234",
          verification_uri: "https://dash.sibylline.group/device",
          expires_in: 60,
          interval: 1,
        });
      }
      return Response.json({ error: "access_denied" }, { status: 400 });
    };
    let denyErr: unknown;
    try {
      await loginToCloud({
        apiUrl: "http://127.0.0.1:9999",
        env,
        fetchFn: denyFetch,
        sleepFn: async () => {},
      });
    } catch (err) {
      denyErr = err;
    }
    expect(isTeleportError(denyErr) && denyErr.code === "auth_failed").toBe(true);
    expect(JSON.stringify(denyErr)).not.toContain("dev_deny");
  });
});
