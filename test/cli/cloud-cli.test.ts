import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../../src/cli/index";
import {
  parseRunId,
  parseSessionId,
  TELEPORT_BUNDLE_VERSION,
  type SessionExportPayload,
  type TeleportBundleV1,
} from "../../src/core/index";
import { captureWorkspace, execGit, inspectRepo, leaseFilePath, materializeWorkspace, readSessionLease } from "../../src/git/index";

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

const RUN_ID = parseRunId("01JDEMRN000000000000000099");
const SESSION_ID = parseSessionId("ses_0123456789cloud1");
const BEARER = "sib_01JDEMRN000000000000000001_clitesttoken1234";
const DAT_TOKEN = "dat_01JDEMRN000000000000000001_ephemeralattachpw";

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop();
    if (s !== undefined) await s.stop(true);
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d !== undefined) rmSync(d, { recursive: true, force: true });
  }
});

function startMockLocalOpenCode(
  initial: Map<string, SessionExportPayload>,
  options?: {
    readonly models?: ReadonlyArray<{
      readonly id: string;
      readonly providerID: string;
      readonly enabled: boolean;
      readonly variants?: ReadonlyArray<{ readonly id: string }>;
    }>;
  },
) {
  const sessions = new Map(initial);
  const modelUpdates: Array<{ sessionId: string; model: unknown }> = [];
  const prompts: Array<{ sessionId: string; text: string }> = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname === "/api/model" && options?.models !== undefined) {
        return Response.json({ data: options.models });
      }
      if (req.method === "POST" && /^\/api\/session\/[^/]+\/interrupt$/.test(url.pathname)) {
        return Response.json({ interrupted: false });
      }
      const prm = /^\/api\/session\/([^/]+)\/prompt$/.exec(url.pathname);
      if (req.method === "POST" && prm) {
        const body = (await req.json()) as { text?: string };
        prompts.push({ sessionId: prm[1]!, text: body.text ?? "" });
        return new Response(null, { status: 204 });
      }
      const mod = /^\/api\/session\/([^/]+)\/model$/.exec(url.pathname);
      if (req.method === "POST" && mod) {
        const body = (await req.json()) as { model?: unknown };
        modelUpdates.push({ sessionId: mod[1]!, model: body.model });
        const found = sessions.get(mod[1]!);
        if (found !== undefined) {
          sessions.set(mod[1]!, { ...found, info: { ...found.info, model: body.model } });
        }
        return new Response(null, { status: 204 });
      }
      if (req.method === "POST" && /^\/api\/experimental\/session\/[^/]+\/wait$/.test(url.pathname)) {
        return new Response(null, { status: 204 });
      }
      const exp = /^\/api\/experimental\/session\/([^/]+)\/export$/.exec(url.pathname);
      if (req.method === "GET" && exp) {
        const found = sessions.get(exp[1]!);
        return found ? Response.json({ data: found }) : Response.json({ error: "not_found" }, { status: 404 });
      }
      const del = /^\/api\/session\/([^/]+)$/.exec(url.pathname);
      if (req.method === "DELETE" && del) {
        sessions.delete(del[1]!);
        return Response.json({ deleted: true });
      }
      if (req.method === "POST" && url.pathname === "/api/experimental/session/import") {
        const payload = (await req.json()) as SessionExportPayload;
        if (sessions.has(payload.info.id)) {
          return Response.json({ _tag: "ConflictError", message: "Session already exists" }, { status: 409 });
        }
        sessions.set(payload.info.id, payload);
        return Response.json({ data: { id: payload.info.id } });
      }
      return new Response("not found", { status: 404 });
    },
  });
  servers.push(server);
  return { url: `http://127.0.0.1:${server.port}`, sessions, modelUpdates, prompts };
}

async function setupGithubRepo(root: string) {
  const origin = join(root, "origin.git");
  const local = join(root, "local");
  const cloudSandbox = join(root, "cloud-sandbox");
  const freshClone = join(root, "fresh-clone");
  mkdirSync(origin, { recursive: true });
  await execGit(["init", "--bare", "-b", "main"], { cwd: origin });
  await execGit(["clone", origin, local], { cwd: root });
  await execGit(["config", "user.email", "dev@example.com"], { cwd: local });
  await execGit(["config", "user.name", "Dev"], { cwd: local });
  writeFileSync(join(local, "app.ts"), "export const n = 1;\n");
  await execGit(["add", "."], { cwd: local });
  await execGit(["commit", "-m", "initial"], { cwd: local });
  await execGit(["push", "-u", "origin", "main"], { cwd: local });

  await execGit(["clone", origin, cloudSandbox], { cwd: root });
  await execGit(["config", "user.email", "cloud@example.com"], { cwd: cloudSandbox });
  await execGit(["config", "user.name", "Cloud"], { cwd: cloudSandbox });
  await execGit(["clone", origin, freshClone], { cwd: root });

  // Point origin URL at a valid github.com URL (never contacted over network)
  await execGit(["remote", "set-url", "origin", "https://github.com/acme/teleport-demo.git"], { cwd: local });
  await execGit(["remote", "set-url", "origin", "https://github.com/acme/teleport-demo.git"], { cwd: freshClone });
  return { local, cloudSandbox, freshClone };
}

describe("CLI end-to-end Sibylline Cloud round-trip", () => {
  // admits: integration: proves full CLI round-trip (teleport login -> teleport cloud -> mock Demeter server + local opencode server -> teleport local and fresh-clone teleport pull <runId>) with dat_token never printed to stdout/JSON or persisted to .git/teleport-leases.json
  test("runs login -> cloud push (+ attach env) -> local pull -> fresh-clone pull <runId> -> logout cleanly", async () => {
    const root = makeTempDir("tpt-cloud-cli-");
    const { local, cloudSandbox, freshClone } = await setupGithubRepo(root);
    const credPath = join(root, "credentials.json");

    // Local unpushed commit + dirty edit
    writeFileSync(join(local, "local.ts"), "export const fromLocal = true;\n");
    await execGit(["add", "local.ts"], { cwd: local });
    await execGit(["commit", "-m", "local unpushed commit"], { cwd: local });
    writeFileSync(join(local, "app.ts"), "export const n = 2;\n");

    const localServer = startMockLocalOpenCode(
      new Map([
        [
          SESSION_ID,
          {
            info: { id: SESSION_ID, model: { id: "gemini-4-neon", providerID: "google", variant: "xhigh" } },
            messages: [{ id: "m1", role: "user", text: "local turn" }],
          },
        ],
      ]),
    );

    let exportCalls = 0;
    let storedExportBundle: TeleportBundleV1 | null = null;

    const mockCloud = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "POST" && url.pathname === "/v1/device/code") {
          return Response.json({
            device_code: "dev_opaque_99",
            user_code: "CLOUD-1234",
            verification_uri: "https://dash.sibylline.group/device",
            verification_uri_complete: "https://dash.sibylline.group/device?code=CLOUD-1234",
            expires_in: 600,
            interval: 1,
          });
        }
        if (req.method === "POST" && url.pathname === "/v1/device/token") {
          return Response.json({
            access_token: BEARER,
            token_type: "Bearer",
            token_id: "tok_cli",
            name: "test-laptop",
            scopes: ["demeter:write"],
          });
        }
        if (req.headers.get("authorization") !== `Bearer ${BEARER}`) {
          return Response.json({ code: "invalid_token" }, { status: 401 });
        }
        if (req.method === "POST" && url.pathname === "/v1/demeter/runs/teleport") {
          const incoming = (await req.json()) as TeleportBundleV1;
          await materializeWorkspace({ cwd: cloudSandbox, bundle: incoming });
          // Simulate cloud agent committing + adding a Latin-1 dirty edit + adding a message
          writeFileSync(join(cloudSandbox, "cloud.ts"), "export const fromCloud = true;\n");
          await execGit(["add", "cloud.ts"], { cwd: cloudSandbox });
          await execGit(["commit", "-m", "cloud agent commit"], { cwd: cloudSandbox });
          writeFileSync(join(cloudSandbox, "app.ts"), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
          const cap = await captureWorkspace({ cwd: cloudSandbox, baseSha: incoming.repo.base_sha });
          storedExportBundle = {
            version: TELEPORT_BUNDLE_VERSION,
            repo: { ...cap.repo, remote_url: "https://github.com/acme/teleport-demo.git" },
            git_bundle: cap.git_bundle,
            worktree_patch: cap.worktree_patch,
            untracked_archive: cap.untracked_archive,
            session: {
              info: { id: SESSION_ID, model: { id: "gemini-4-neon", providerID: "opencode", variant: "xhigh" } },
              messages: [
                ...incoming.session.messages,
                { id: "m2", role: "assistant", text: "finished in Sibylline Cloud" },
              ],
            },
            lease: {
              lease_id: `tpt_${RUN_ID}` as TeleportBundleV1["lease"]["lease_id"],
              from_host: `demeter:${RUN_ID}`,
              issued_at: new Date().toISOString(),
            },
          };
          return Response.json({
            run_id: RUN_ID,
            session_id: SESSION_ID,
            status: "running",
            attach_url: `${url.origin}/v1/demeter/runs/${RUN_ID}/opencode`,
            dat_token: DAT_TOKEN,
            dat_expires_at: "2099-01-01T00:00:00.000Z",
          });
        }
        if (req.method === "POST" && url.pathname === `/v1/demeter/runs/${RUN_ID}/export`) {
          exportCalls += 1;
          return Response.json({ run_id: RUN_ID, status: "succeeded", bundle: storedExportBundle });
        }
        return new Response("not found", { status: 404 });
      },
    });
    servers.push(mockCloud);

    const cloudUrl = `http://127.0.0.1:${mockCloud.port}`;
    const env = { TELEPORT_CREDENTIALS_PATH: credPath, TELEPORT_CLOUD_URL: cloudUrl };

    // 1. teleport login + whoami
    const loginOut: string[] = [];
    const loginErr: string[] = [];
    const loginCode = await runCli(["login", "--url", cloudUrl, "--no-browser"], {
      stdout: (l) => loginOut.push(l),
      stderr: (l) => loginErr.push(l),
      env,
      isTTY: true,
      sleepFn: async () => {},
    });
    expect(loginCode).toBe(0);
    expect(loginErr.join("\n")).toContain("CLOUD-1234");
    expect(loginOut.join("\n")).not.toContain(BEARER);

    const whoamiOut: string[] = [];
    expect(
      await runCli(["whoami", "--url", cloudUrl, "--json"], {
        stdout: (l) => whoamiOut.push(l),
        stderr: () => {},
        env,
      }),
    ).toBe(0);
    expect(JSON.parse(whoamiOut.join("\n"))).toMatchObject({ apiUrl: cloudUrl, tokenId: "tok_cli" });
    expect(whoamiOut.join("\n")).not.toContain(BEARER);

    // 2. teleport cloud (TTY auto-attaches with dat_token in spawnAttach options, never printed or stored in lease)
    const pushOut: string[] = [];
    const attached: Array<{ serverUrl: string; sessionId: string; password?: string }> = [];
    const pushCode = await runCli(
      ["cloud", "--session", SESSION_ID, "--dir", local, "--server", localServer.url, "--url", cloudUrl],
      {
        stdout: (l) => pushOut.push(l),
        stderr: () => {},
        env,
        isTTY: true,
        sleepFn: async () => {},
        spawnAttach: async (opts) => {
          attached.push({
            serverUrl: opts.serverUrl,
            sessionId: opts.sessionId,
            ...(opts.password !== undefined ? { password: opts.password } : {}),
          });
          return 0;
        },
      },
    );
    expect(pushCode).toBe(0);
    expect(pushOut.join("\n")).toContain(RUN_ID);
    expect(pushOut.join("\n")).not.toContain(DAT_TOKEN);
    expect(pushOut.join("\n")).not.toContain(BEARER);
    expect(attached).toEqual([
      {
        serverUrl: `${cloudUrl}/v1/demeter/runs/${RUN_ID}/opencode`,
        sessionId: SESSION_ID,
        password: DAT_TOKEN,
      },
    ]);

    const localGitDir = (await inspectRepo(local)).gitDir;
    const rawLeaseJson = readFileSync(leaseFilePath(localGitDir), "utf8");
    expect(rawLeaseJson).not.toContain(DAT_TOKEN);
    expect(rawLeaseJson).not.toContain(BEARER);
    const lease = readSessionLease(localGitDir, SESSION_ID);
    expect(lease?.state).toBe("handed_off");
    expect(lease?.remote?.runId).toBe(RUN_ID);
    expect(lease?.handoff_model).toEqual({ id: "gemini-4-neon", providerID: "google", variant: "xhigh" });

    // 3. teleport local (auto-resolves the sole handed-off cloud lease without --session!)
    const pullOut: string[] = [];
    const pullErr: string[] = [];
    const pullCode = await runCli(["local", "--dir", local, "--server", localServer.url], {
      stdout: (l) => pullOut.push(l),
      stderr: (l) => pullErr.push(l),
      env,
      sleepFn: async () => {},
    });
    expect([pullCode, pullErr]).toEqual([0, []]);
    expect(readFileSync(join(local, "cloud.ts"), "utf8")).toBe("export const fromCloud = true;\n");
    expect(readFileSync(join(local, "app.ts")).equals(Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]))).toBe(true);
    expect(localServer.sessions.get(SESSION_ID)?.messages.length).toBe(2);
    expect(localServer.sessions.get(SESSION_ID)?.info["model"]).toEqual({
      id: "gemini-4-neon",
      providerID: "google",
      variant: "xhigh",
    });
    expect(localServer.modelUpdates).toEqual([
      { sessionId: SESSION_ID, model: { id: "gemini-4-neon", providerID: "google", variant: "xhigh" } },
    ]);
    expect(readSessionLease(localGitDir, SESSION_ID)?.state).toBe("local_active");

    // 4. Dirty fresh clone refuses teleport pull <runId> BEFORE calling /export!
    const callsBeforeDirty = exportCalls;
    writeFileSync(join(freshClone, "app.ts"), "uncommitted local work\n");
    const dirtyErr: string[] = [];
    const dirtyCode = await runCli(
      ["pull", RUN_ID, "--dir", freshClone, "--server", localServer.url, "--url", cloudUrl],
      { stdout: () => {}, stderr: (l) => dirtyErr.push(l), env, sleepFn: async () => {} },
    );
    expect(dirtyCode).toBe(5);
    expect(dirtyErr.join("\n")).toContain("workspace_diverged");
    expect(exportCalls).toBe(callsBeforeDirty);

    // 5. Clean fresh clone succeeds with teleport pull <runId> (no prior local lease!)
    await execGit(["checkout", "--", "app.ts"], { cwd: freshClone });
    const freshCode = await runCli(
      ["pull", RUN_ID, "--dir", freshClone, "--server", localServer.url, "--url", cloudUrl],
      { stdout: () => {}, stderr: () => {}, env, sleepFn: async () => {} },
    );
    expect(freshCode).toBe(0);
    expect(readFileSync(join(freshClone, "cloud.ts"), "utf8")).toBe("export const fromCloud = true;\n");

    // 6. logout removes credentials
    expect(await runCli(["logout", "--url", cloudUrl], { stdout: () => {}, stderr: () => {}, env })).toBe(0);
    expect(await runCli(["whoami", "--url", cloudUrl], { stdout: () => {}, stderr: () => {}, env })).toBe(2);
  });

  // admits: algorithmic: proves failed cloud push reverts handing_off -> local_active (SM3) and ambiguous multi-lease teleport local fails closed without guessing latest
  test("reverts lease on failed cloud push and refuses ambiguous multi-lease pull", async () => {
    const root = makeTempDir("tpt-cloud-sm-");
    const { local } = await setupGithubRepo(root);
    const localServer = startMockLocalOpenCode(
      new Map([[SESSION_ID, { info: { id: SESSION_ID }, messages: [] }]]),
    );

    const errLines: string[] = [];
    const code = await runCli(
      [
        "cloud",
        "--session",
        SESSION_ID,
        "--dir",
        local,
        "--server",
        localServer.url,
        "--url",
        "http://127.0.0.1:9998",
        "--no-attach",
      ],
      {
        stdout: () => {},
        stderr: (l) => errLines.push(l),
        env: { TELEPORT_CLOUD_TOKEN: BEARER },
        fetchFn: async () => Response.json({ code: "session_held" }, { status: 409 }),
      },
    );
    expect(code).toBe(5);
    expect(errLines.join("\n")).toContain("lease_conflict");
    const gitDir = (await inspectRepo(local)).gitDir;
    // Compensating abortLocalHandoff restored local_active (never stranded in handing_off)
    expect(readSessionLease(gitDir, SESSION_ID)?.state).toBe("local_active");

    // Seed two handed_off leases and verify `teleport local` refuses ambiguity
    writeFileSync(
      leaseFilePath(gitDir),
      JSON.stringify({
        version: 1,
        sessions: {
          ses_11111111aaaa: {
            session_id: "ses_11111111aaaa",
            state: "handed_off",
            generation: 2,
            lease_id: "tpt_11111111aaaa",
            op_token: null,
            op_started_at: null,
            from_host: "laptop",
            remote: { url: "https://api.sibylline.group", directory: "", transport: "cloud", runId: RUN_ID },
            handoff_head_sha: "a".repeat(40),
            handoff_fingerprint: "fp1",
            updated_at: "2026-12-08T00:00:00.000Z",
          },
          ses_22222222bbbb: {
            session_id: "ses_22222222bbbb",
            state: "handed_off",
            generation: 2,
            lease_id: "tpt_22222222bbbb",
            op_token: null,
            op_started_at: null,
            from_host: "laptop",
            remote: { url: "https://api.sibylline.group", directory: "", transport: "cloud", runId: RUN_ID },
            handoff_head_sha: "a".repeat(40),
            handoff_fingerprint: "fp2",
            updated_at: "2026-12-08T00:01:00.000Z",
          },
        },
      }),
    );
    const ambigErr: string[] = [];
    const ambigCode = await runCli(["local", "--dir", local, "--server", localServer.url], {
      stdout: () => {},
      stderr: (l) => ambigErr.push(l),
      env: { TELEPORT_CLOUD_TOKEN: BEARER },
    });
    expect(ambigCode).toBe(2);
    expect(ambigErr.join("\n")).toContain("Multiple handed-off sessions");
  });

  // admits: integration: proves an oversized (>17 MiB) multi-compaction session with an embedded token on detached HEAD trims to keepID on cloud push, redacts credentials, and losslessly stitches pre-compaction history on pull
  test("trims >16 MiB compacted session on cloud push, redacts tokens, normalizes detached HEAD, and stitches history back on pull", async () => {
    const root = makeTempDir("tpt-cloud-trim-");
    const { local } = await setupGithubRepo(root);
    // Detach HEAD to match a stale detached checkout
    await execGit(["checkout", "--detach", "HEAD"], { cwd: local });

    const leakedTok = ["sib", "_", "0123456789abcdefghijklmnopqrstuvwxyz"].join("");
    const bigChunk = "A".repeat(4 * 1024 * 1024);
    const initialMessages: Record<string, unknown>[] = [
      { id: "msg_old_1", type: "user", text: bigChunk },
      { id: "msg_old_2", type: "assistant", text: bigChunk },
      { id: "msg_old_3", type: "user", text: bigChunk },
      { id: "msg_old_4", type: "assistant", text: bigChunk },
      { id: "msg_old_5", type: "user", text: bigChunk }, // >20 MiB total before keepID
      { id: "msg_keep", type: "assistant", text: `Recent context mentioning ${leakedTok}` },
      {
        id: "msg_comp",
        type: "compaction",
        status: "completed",
        metadata: { keepID: "msg_keep" },
        summary: "Compacted summary of earlier work",
      },
      { id: "msg_live", type: "user", text: "Continue in cloud" },
    ];
    const localServer = startMockLocalOpenCode(
      new Map([[SESSION_ID, { info: { id: SESSION_ID }, messages: initialMessages }]]),
    );

    let pushedBodyBytes = 0;
    let pushedBranch = "";
    let pushedBundle: Record<string, unknown> | null = null;
    const cloudSrv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "POST" && url.pathname === "/v1/demeter/runs/teleport") {
          const raw = await req.text();
          pushedBodyBytes = Buffer.byteLength(raw, "utf8");
          pushedBundle = JSON.parse(raw) as Record<string, unknown>;
          pushedBranch = ((pushedBundle["repo"] as Record<string, unknown>)["branch"] as string) ?? "";
          return Response.json(
            {
              run_id: RUN_ID,
              session_id: SESSION_ID,
              status: "running",
              attach_url: `${url.origin}/v1/demeter/runs/${RUN_ID}/opencode`,
              dat_token: DAT_TOKEN,
              dat_expires_at: "2030-01-01T00:00:00.000Z",
            },
            { status: 201 },
          );
        }
        if (req.method === "POST" && url.pathname === `/v1/demeter/runs/${RUN_ID}/export`) {
          const pushedSess = pushedBundle!["session"] as {
            info: Record<string, unknown>;
            messages: Record<string, unknown>[];
          };
          return Response.json({
            run_id: RUN_ID,
            status: "completed",
            bundle: {
              ...pushedBundle,
              session: {
                info: pushedSess.info,
                messages: [
                  ...pushedSess.messages,
                  { id: "msg_cloud_reply", type: "assistant", text: "Finished cloud turn!" },
                ],
              },
              lease: { lease_id: "tpt_cloud_ret_01", from_host: "demeter", issued_at: "2026-12-11T07:00:00.000Z" },
            },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    servers.push(cloudSrv);
    const cloudUrl = `http://127.0.0.1:${cloudSrv.port}`;

    // Push dirty detached HEAD with >20 MiB transcript
    const pushErr: string[] = [];
    const pushCode = await runCli(
      ["cloud", "--session", SESSION_ID, "--dir", local, "--server", localServer.url, "--url", cloudUrl, "--no-attach"],
      {
        stdout: () => {},
        stderr: (l) => pushErr.push(l),
        env: { TELEPORT_CLOUD_TOKEN: BEARER },
        sleepFn: async () => {},
      },
    );
    expect([pushCode, pushErr]).toEqual([0, []]);
    // Wire payload was trimmed well under 16 MiB and credential was redacted before upload
    expect(pushedBodyBytes).toBeLessThan(1024 * 1024);
    expect(pushedBranch).toMatch(/^teleport\/detached-[0-9a-f]{8}$/);
    const wireJson = JSON.stringify(pushedBundle);
    expect(wireJson).not.toContain(leakedTok);
    expect(wireJson).toContain("[REDACTED]");
    const pushedMsgs = (pushedBundle!["session"] as { messages: Record<string, unknown>[] }).messages;
    expect(pushedMsgs.map((m) => m["id"])).toEqual(["msg_keep", "msg_comp", "msg_live"]);

    // Pull back locally: all 5 pre-compaction local messages are stitched back ahead of cloud turns!
    const pullErr: string[] = [];
    const pullCode = await runCli(
      ["local", "--clean", "--dir", local, "--server", localServer.url],
      {
        stdout: () => {},
        stderr: (l) => pullErr.push(l),
        env: { TELEPORT_CLOUD_TOKEN: BEARER },
        sleepFn: async () => {},
      },
    );
    expect([pullCode, pullErr]).toEqual([0, []]);
    const finalMsgs = localServer.sessions.get(SESSION_ID)?.messages ?? [];
    expect(finalMsgs.map((m) => m["id"])).toEqual([
      "msg_old_1",
      "msg_old_2",
      "msg_old_3",
      "msg_old_4",
      "msg_old_5",
      "msg_keep",
      "msg_comp",
      "msg_live",
      "msg_cloud_reply",
    ]);
  });

  // admits: integration: proves cloud-originated teleport local/pull with no prior lease queries GET /api/model, remaps opencode/* to local provider preserving or dropping variant, surfaces remap in JSON and CLI output, and warns without failing when no local provider matches
  test("remaps cloud-originated opencode/* model on pull via /api/model and reports remap or warning in JSON and CLI output", async () => {
    const root = makeTempDir("tpt-cloud-model-pull-");
    const { local, cloudSandbox } = await setupGithubRepo(root);
    const baseSha = (await inspectRepo(local)).headSha;
    const cap = await captureWorkspace({ cwd: cloudSandbox, baseSha });

    let nextCloudModel: { readonly id: string; readonly providerID: string; readonly variant?: string } = {
      id: "gemini-4-hydrogen",
      providerID: "opencode",
      variant: "xhigh",
    };

    const localServer = startMockLocalOpenCode(new Map(), {
      models: [
        {
          id: "gemini-4-hydrogen",
          providerID: "google",
          enabled: true,
          variants: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }],
        },
        {
          id: "claude-opus-4-6",
          providerID: "anthropic",
          enabled: true,
          variants: [{ id: "medium" }, { id: "high" }],
        },
      ],
    });

    const mockCloud = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "POST" && url.pathname === `/v1/demeter/runs/${RUN_ID}/export`) {
          const bundle: TeleportBundleV1 = {
            version: TELEPORT_BUNDLE_VERSION,
            repo: { ...cap.repo, remote_url: "https://github.com/acme/teleport-demo.git" },
            git_bundle: cap.git_bundle,
            worktree_patch: cap.worktree_patch,
            untracked_archive: cap.untracked_archive,
            session: {
              info: { id: SESSION_ID, model: nextCloudModel },
              messages: [{ id: "m1", role: "assistant", text: "cloud work" }],
            },
            lease: {
              lease_id: `tpt_${RUN_ID}` as TeleportBundleV1["lease"]["lease_id"],
              from_host: `demeter:${RUN_ID}`,
              issued_at: new Date().toISOString(),
            },
          };
          return Response.json({ run_id: RUN_ID, status: "succeeded", bundle });
        }
        return new Response("not found", { status: 404 });
      },
    });
    servers.push(mockCloud);
    const cloudUrl = `http://127.0.0.1:${mockCloud.port}`;
    const env = { TELEPORT_CLOUD_TOKEN: BEARER, TELEPORT_CLOUD_URL: cloudUrl };

    // 1. JSON pull: opencode/gemini-4-hydrogen (xhigh) -> google/gemini-4-hydrogen (xhigh)
    const jsonOut: string[] = [];
    const jsonErr: string[] = [];
    const jsonCode = await runCli(
      ["local", RUN_ID, "--dir", local, "--server", localServer.url, "--url", cloudUrl, "--json"],
      { stdout: (l) => jsonOut.push(l), stderr: (l) => jsonErr.push(l), env, sleepFn: async () => {} },
    );
    expect([jsonCode, jsonErr]).toEqual([0, []]);
    const parsedJson = JSON.parse(jsonOut.join("\n")) as {
      modelRemap?: { from: unknown; to: unknown };
      modelWarning?: string;
    };
    expect(parsedJson.modelRemap).toEqual({
      from: { id: "gemini-4-hydrogen", providerID: "opencode", variant: "xhigh" },
      to: { id: "gemini-4-hydrogen", providerID: "google", variant: "xhigh" },
    });
    expect(parsedJson.modelWarning).toBeUndefined();
    expect(localServer.modelUpdates).toEqual([
      { sessionId: SESSION_ID, model: { id: "gemini-4-hydrogen", providerID: "google", variant: "xhigh" } },
    ]);

    // 2. Terminal pull with unsupported variant: opencode/claude-opus-4-6 (xhigh) -> anthropic/claude-opus-4-6 (default)
    nextCloudModel = { id: "claude-opus-4-6", providerID: "opencode", variant: "xhigh" };
    localServer.modelUpdates.length = 0;
    const textOut: string[] = [];
    const textCode = await runCli(
      ["pull", RUN_ID, "--dir", local, "--server", localServer.url, "--url", cloudUrl, "--force"],
      { stdout: (l) => textOut.push(l), stderr: () => {}, env, sleepFn: async () => {} },
    );
    expect(textCode).toBe(0);
    expect(localServer.modelUpdates).toEqual([
      { sessionId: SESSION_ID, model: { id: "claude-opus-4-6", providerID: "anthropic" } },
    ]);
    expect(textOut.join("\n")).toContain(
      "model:    opencode/claude-opus-4-6 (xhigh) -> anthropic/claude-opus-4-6 (default)",
    );

    // 3. No-match model: pull still succeeds (exit 0), skips setModel, and emits warning in JSON and terminal output
    nextCloudModel = { id: "cloud-only-model", providerID: "opencode", variant: "high" };
    localServer.modelUpdates.length = 0;
    const warnJsonOut: string[] = [];
    const warnJsonCode = await runCli(
      ["local", RUN_ID, "--dir", local, "--server", localServer.url, "--url", cloudUrl, "--force", "--json"],
      { stdout: (l) => warnJsonOut.push(l), stderr: () => {}, env, sleepFn: async () => {} },
    );
    expect(warnJsonCode).toBe(0);
    expect(localServer.modelUpdates).toEqual([]);
    const warnParsed = JSON.parse(warnJsonOut.join("\n")) as { modelRemap?: unknown; modelWarning?: string };
    expect(warnParsed.modelRemap).toBeUndefined();
    expect(warnParsed.modelWarning).toContain("opencode/cloud-only-model (high)");

    const warnTextOut: string[] = [];
    const warnTextCode = await runCli(
      ["local", RUN_ID, "--dir", local, "--server", localServer.url, "--url", cloudUrl, "--force"],
      { stdout: (l) => warnTextOut.push(l), stderr: () => {}, env, sleepFn: async () => {} },
    );
    expect(warnTextCode).toBe(0);
    expect(warnTextOut.join("\n")).toContain("warning:  Session model opencode/cloud-only-model (high)");
  });

  // admits: integration: proves teleport local/pull auto-resumes interrupted mid-turn cloud sessions locally after model remap, respects --pause, skips completed sessions, and never prompts when modelWarning is set
  test("auto-resumes interrupted mid-turn cloud sessions locally unless --pause, completed, or model unavailable", async () => {
    const root = makeTempDir("tpt-cloud-pull-resume-");
    const { local, cloudSandbox } = await setupGithubRepo(root);
    const baseSha = (await inspectRepo(local)).headSha;
    const cap = await captureWorkspace({ cwd: cloudSandbox, baseSha });

    let nextOutcome: string = "interrupted";
    let nextModel: { readonly id: string; readonly providerID: string; readonly variant?: string } = {
      id: "gemini-4-hydrogen",
      providerID: "opencode",
      variant: "default",
    };

    const localServer = startMockLocalOpenCode(new Map(), {
      models: [
        {
          id: "gemini-4-hydrogen",
          providerID: "google",
          enabled: true,
          variants: [{ id: "low" }, { id: "high" }],
        },
      ],
    });

    const mockCloud = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "POST" && url.pathname === `/v1/demeter/runs/${RUN_ID}/export`) {
          const bundle: TeleportBundleV1 = {
            version: TELEPORT_BUNDLE_VERSION,
            repo: { ...cap.repo, remote_url: "https://github.com/acme/teleport-demo.git" },
            git_bundle: cap.git_bundle,
            worktree_patch: cap.worktree_patch,
            untracked_archive: cap.untracked_archive,
            session: {
              info: { id: SESSION_ID, outcome: nextOutcome, model: nextModel },
              messages:
                nextOutcome === "succeeded"
                  ? [{ id: "m1", type: "assistant", finish: "stop" }]
                  : [{ id: "m1", type: "assistant", finish: "error", error: { type: "aborted" } }],
            },
            lease: {
              lease_id: `tpt_${RUN_ID}` as TeleportBundleV1["lease"]["lease_id"],
              from_host: `demeter:${RUN_ID}`,
              issued_at: new Date().toISOString(),
            },
          };
          return Response.json({ run_id: RUN_ID, status: "succeeded", bundle });
        }
        return new Response("not found", { status: 404 });
      },
    });
    servers.push(mockCloud);
    const cloudUrl = `http://127.0.0.1:${mockCloud.port}`;
    const env = { TELEPORT_CLOUD_TOKEN: BEARER, TELEPORT_CLOUD_URL: cloudUrl };

    // 1. Default pull of interrupted run: remaps model AND sends continuation prompt (resumed: true)
    const out1: string[] = [];
    const code1 = await runCli(
      ["local", RUN_ID, "--dir", local, "--server", localServer.url, "--url", cloudUrl, "--json"],
      { stdout: (l) => out1.push(l), stderr: () => {}, env, sleepFn: async () => {} },
    );
    expect(code1).toBe(0);
    const parsed1 = JSON.parse(out1.join("\n")) as { resumed: boolean; modelRemap?: unknown };
    expect(parsed1.resumed).toBe(true);
    expect(parsed1.modelRemap).toBeDefined();
    expect(localServer.modelUpdates).toHaveLength(1);
    expect(localServer.prompts).toHaveLength(1);
    expect(localServer.prompts[0]!.sessionId).toBe(SESSION_ID);
    expect(localServer.prompts[0]!.text).toContain("Continue your in-progress task");

    // 2. Text output surfaces `resumed:  yes`
    localServer.prompts.length = 0;
    const textOut: string[] = [];
    const textCode = await runCli(
      ["local", RUN_ID, "--dir", local, "--server", localServer.url, "--url", cloudUrl, "--force"],
      { stdout: (l) => textOut.push(l), stderr: () => {}, env, sleepFn: async () => {} },
    );
    expect(textCode).toBe(0);
    expect(textOut.join("\n")).toContain("resumed:  yes");
    expect(localServer.prompts).toHaveLength(1);

    // 3. --pause suppresses auto-resume even when interrupted
    localServer.prompts.length = 0;
    const pausedOut: string[] = [];
    const pausedCode = await runCli(
      ["local", RUN_ID, "--dir", local, "--server", localServer.url, "--url", cloudUrl, "--force", "--pause", "--json"],
      { stdout: (l) => pausedOut.push(l), stderr: () => {}, env, sleepFn: async () => {} },
    );
    expect(pausedCode).toBe(0);
    expect((JSON.parse(pausedOut.join("\n")) as { resumed: boolean }).resumed).toBe(false);
    expect(localServer.prompts).toHaveLength(0);

    // 4. Unavailable local model suppresses auto-resume so we never kick a doomed turn
    nextModel = { id: "cloud-only-model", providerID: "opencode" };
    localServer.prompts.length = 0;
    const warnOut: string[] = [];
    const warnCode = await runCli(
      ["local", RUN_ID, "--dir", local, "--server", localServer.url, "--url", cloudUrl, "--force", "--json"],
      { stdout: (l) => warnOut.push(l), stderr: () => {}, env, sleepFn: async () => {} },
    );
    expect(warnCode).toBe(0);
    const warnParsed = JSON.parse(warnOut.join("\n")) as { resumed: boolean; modelWarning?: string };
    expect(warnParsed.modelWarning).toBeDefined();
    expect(warnParsed.resumed).toBe(false);
    expect(localServer.prompts).toHaveLength(0);

    // 5. Completed session (outcome="succeeded") does not auto-resume
    nextModel = { id: "gemini-4-hydrogen", providerID: "opencode", variant: "default" };
    nextOutcome = "succeeded";
    localServer.prompts.length = 0;
    const doneOut: string[] = [];
    const doneCode = await runCli(
      ["local", RUN_ID, "--dir", local, "--server", localServer.url, "--url", cloudUrl, "--force", "--json"],
      { stdout: (l) => doneOut.push(l), stderr: () => {}, env, sleepFn: async () => {} },
    );
    expect(doneCode).toBe(0);
    expect((JSON.parse(doneOut.join("\n")) as { resumed: boolean }).resumed).toBe(false);
    expect(localServer.prompts).toHaveLength(0);
  });
});
