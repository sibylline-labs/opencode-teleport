import { describe, expect, test } from "bun:test";
import { isTeleportError, parseSessionId, type SessionExportPayload } from "../../src/core/index";
import { buildAttachCommand, buildOriginBoundHeaders, OpenCodeServerClient } from "../../src/opencode/index";

const SID = parseSessionId("ses_opencode12345678");

describe("opencode V2 client", () => {
  // admits: boundary-io: verifies origin-bound Basic auth refusal across hosts and V2 attach CLI argv shape
  test("refuses cross-origin credential dispatch and builds V2 --server/--session attach argv", () => {
    const headers = buildOriginBoundHeaders(
      { url: "http://127.0.0.1:4096", password: "pw" },
      "http://127.0.0.1:4096/api/info",
    );
    expect(headers["Authorization"]).toBe(`Basic ${Buffer.from("opencode:pw").toString("base64")}`);

    let err: unknown;
    try {
      buildOriginBoundHeaders(
        { url: "http://127.0.0.1:4096", password: "pw" },
        "http://evil.example.com:4096/api/info",
      );
    } catch (e) {
      err = e;
    }
    expect(isTeleportError(err) && err.code === "auth_origin_mismatch").toBe(true);

    expect(
      buildAttachCommand({
        serverUrl: "https://box.tail.ts.net:4096/",
        sessionId: SID,
        directory: "/workspace/app",
      }),
    ).toEqual(["opencode", "--server", "https://box.tail.ts.net:4096", "--session", SID, "/workspace/app"]);
  });

  // admits: boundary-io: proves 409 replace-import exports backup, deletes existing session, retries import, and restores backup if re-import fails
  test("handles 409 conflict with backup-delete-import and restores backup on re-import failure", async () => {
    const backupPayload: SessionExportPayload = {
      info: { id: SID, title: "Original" },
      messages: [{ id: "msg_1", type: "shell", command: "echo old" }],
    };
    const incomingPayload: SessionExportPayload = {
      info: { id: SID, title: "Updated" },
      messages: [{ id: "msg_1" }, { id: "msg_2" }],
    };

    const calls: string[] = [];
    let importAttempt = 0;

    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      const pathname = new URL(url).pathname;
      calls.push(`${method} ${pathname}`);

      if (method === "GET" && pathname.endsWith("/export")) {
        return new Response(JSON.stringify({ data: backupPayload }), { status: 200 });
      }
      if (method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      if (method === "POST" && pathname === "/api/experimental/session/import") {
        importAttempt += 1;
        if (importAttempt === 1) return new Response(JSON.stringify({ _tag: "ConflictError" }), { status: 409 });
        if (importAttempt === 2) return new Response(JSON.stringify({ _tag: "UnknownError" }), { status: 500 });
        // 3rd call is the rollback restore of backupPayload
        const body = JSON.parse(String(init?.body)) as { info: { title: string } };
        expect(body.info.title).toBe("Original");
        return new Response(JSON.stringify({ data: { id: SID } }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const client = new OpenCodeServerClient({ url: "http://127.0.0.1:4096", fetchImpl: fakeFetch });
    let err: unknown;
    try {
      await client.importSession(incomingPayload, "/repo", { replaceExisting: true });
    } catch (e) {
      err = e;
    }

    expect(isTeleportError(err) && err.code === "opencode_server_error").toBe(true);
    expect(calls).toEqual([
      "POST /api/experimental/session/import",
      `GET /api/experimental/session/${SID}/export`,
      `DELETE /api/session/${SID}`,
      "POST /api/experimental/session/import",
      "POST /api/experimental/session/import",
    ]);
  });

  // admits: boundary-io: proves listModels queries GET /api/model with location[directory], decodes object variants while stripping provider credentials, and returns null on 404 or malformed JSON
  test("listModels decodes /api/model catalog safely and returns null when endpoint is unavailable", async () => {
    const seenUrls: string[] = [];
    const okFetch = (async (input: string | URL | Request): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);
      return Response.json({
        location: { directory: "/repo" },
        data: [
          {
            id: "gemini-4-hydrogen",
            providerID: "google",
            enabled: true,
            settings: { apiKey: "secret-must-be-dropped" },
            variants: [{ id: "low" }, { id: "xhigh" }],
          },
          {
            id: "gemini-4-hydrogen",
            providerID: "opencode",
            enabled: false,
            variants: null,
          },
          { invalid: true },
        ],
      });
    }) as typeof fetch;

    const client = new OpenCodeServerClient({ url: "http://127.0.0.1:4096", fetchImpl: okFetch });
    const models = await client.listModels("/repo");
    expect(seenUrls).toEqual(["http://127.0.0.1:4096/api/model?location%5Bdirectory%5D=%2Frepo"]);
    expect(models).toEqual([
      { id: "gemini-4-hydrogen", providerID: "google", enabled: true, variants: ["low", "xhigh"] },
      { id: "gemini-4-hydrogen", providerID: "opencode", enabled: false, variants: [] },
    ]);
    expect(JSON.stringify(models)).not.toContain("secret-must-be-dropped");

    const notFoundClient = new OpenCodeServerClient({
      url: "http://127.0.0.1:4096",
      fetchImpl: (async () => new Response("Not Found", { status: 404 })) as unknown as typeof fetch,
    });
    expect(await notFoundClient.listModels("/repo")).toBeNull();

    const malformedClient = new OpenCodeServerClient({
      url: "http://127.0.0.1:4096",
      fetchImpl: (async () => Response.json({ unexpected: "shape" })) as unknown as typeof fetch,
    });
    expect(await malformedClient.listModels("/repo")).toBeNull();
  });
});
