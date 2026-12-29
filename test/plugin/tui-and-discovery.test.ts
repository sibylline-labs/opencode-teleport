// admits: integration: pins service.json auto-discovery, --clean detached-HEAD capture/pull preservation, busy auto-resume, cloud DAT minting, batch offload, and native ./tui plugin UX without synthetic LLM turns
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Plugin } from "@opencode/plugin/tui";
import { parseCliArgs, resolveLocalServerConfig, runCli } from "../../src/cli/index";
import { parseCommitSha, parseRunId, parseSessionId, type SessionExportPayload } from "../../src/core/index";
import {
  listOffloadableSessions,
  teleportOffload,
  teleportPull,
  teleportPush,
} from "../../src/engine/index";
import { captureWorkspace, execGit, inspectRepo, readSessionLease } from "../../src/git/index";
import {
  discoverLocalOpenCodeServer,
  OpenCodeServerClient,
} from "../../src/opencode/index";
import {
  buildRexAttachArgs,
  buildSelfAttachCommand,
  createTeleportPlugin,
  parseSlashTeleportArgs,
  resolvePluginLocalServer,
} from "../../src/plugin/index";
import { createTeleportTuiPlugin } from "../../src/plugin/tui";
import { CloudTransport, saveCloudCredential } from "../../src/transport/index";

const TMP_BASE = realpathSync(tmpdir());
const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(TMP_BASE, prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (servers.length > 0) servers.pop()?.stop(true);
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d !== undefined) rmSync(d, { recursive: true, force: true });
  }
});

async function createDetachedDirtyRepo(root: string): Promise<{ readonly repo: string; readonly mainSha: string }> {
  const origin = join(root, "origin.git");
  const repo = join(root, "repo");
  mkdirSync(origin, { recursive: true });
  await execGit(["init", "--bare", "-b", "main"], { cwd: origin });
  await execGit(["clone", origin, repo], { cwd: root });
  await execGit(["config", "user.email", "dev@example.com"], { cwd: repo });
  await execGit(["config", "user.name", "Dev"], { cwd: repo });
  writeFileSync(join(repo, "app.ts"), "export const v = 1;\n");
  await execGit(["add", "."], { cwd: repo });
  await execGit(["commit", "-m", "initial"], { cwd: repo });
  await execGit(["push", "-u", "origin", "main"], { cwd: repo });
  const mainSha = (await execGit(["rev-parse", "HEAD"], { cwd: repo })).stdout.trim();
  await execGit(["checkout", "--detach", "HEAD"], { cwd: repo });
  // Dirty tracked edit + untracked secret file + untracked local scratch
  writeFileSync(join(repo, "app.ts"), "export const v = 999;\n");
  const syntheticSecret = ["sk", "live", "TESTONLY9999999999999999"].join("_");
  writeFileSync(join(repo, ".env"), `API_KEY=${syntheticSecret}\n`);
  writeFileSync(join(repo, "local-notes.txt"), "keep me untouched\n");
  return { repo, mainSha };
}

function startMockOpenCodeServer(opts: {
  readonly sessions: Map<string, SessionExportPayload>;
  readonly activeIds?: Set<string>;
  readonly interruptReturnsTrue?: boolean;
  readonly password?: string;
}) {
  const prompted: Array<{ readonly sessionId: string; readonly text: string }> = [];
  const auth = opts.password ? `Basic ${Buffer.from(`opencode:${opts.password}`).toString("base64")}` : null;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (auth !== null && req.headers.get("authorization") !== auth) {
        return new Response("Unauthorized", { status: 401 });
      }
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname === "/api/session/active") {
        const data: Record<string, { type: string }> = {};
        for (const id of opts.activeIds ?? []) data[id] = { type: "running" };
        return Response.json({ data });
      }
      if (req.method === "GET" && url.pathname === "/api/session") {
        const list = [...opts.sessions.values()].map((s) => ({
          id: s.info.id,
          title: typeof s.info["title"] === "string" ? s.info["title"] : s.info.id,
          location: { directory: "/repo" },
          time: { updated: Date.now() },
        }));
        return Response.json({ data: list });
      }
      if (req.method === "POST" && /^\/api\/session\/[^/]+\/interrupt$/.test(url.pathname)) {
        return Response.json({ interrupted: opts.interruptReturnsTrue === true });
      }
      if (req.method === "POST" && /^\/api\/experimental\/session\/[^/]+\/wait$/.test(url.pathname)) {
        return new Response(null, { status: 204 });
      }
      const exp = /^\/api\/experimental\/session\/([^/]+)\/export$/.exec(url.pathname);
      if (req.method === "GET" && exp) {
        const found = opts.sessions.get(exp[1]!);
        if (!found) return Response.json({ error: "SessionNotFoundError" }, { status: 404 });
        return Response.json({ data: found });
      }
      const del = /^\/api\/session\/([^/]+)$/.exec(url.pathname);
      if (req.method === "DELETE" && del) {
        opts.sessions.delete(del[1]!);
        return new Response(null, { status: 204 });
      }
      if (req.method === "POST" && url.pathname === "/api/experimental/session/import") {
        const body = (await req.json()) as {
          info: SessionExportPayload["info"];
          messages: SessionExportPayload["messages"];
        };
        if (opts.sessions.has(body.info.id)) return Response.json({ error: "ConflictError" }, { status: 409 });
        opts.sessions.set(body.info.id, { info: body.info, messages: body.messages });
        return Response.json({ data: { id: body.info.id } });
      }
      const pr = /^\/api\/session\/([^/]+)\/prompt$/.exec(url.pathname);
      if (req.method === "POST" && pr) {
        const body = (await req.json()) as { text: string };
        prompted.push({ sessionId: pr[1]!, text: body.text });
        return Response.json({ data: { ok: true } });
      }
      return new Response("Not Found", { status: 404 });
    },
  });
  servers.push(server);
  return { url: `http://127.0.0.1:${server.port}`, prompted, sessions: opts.sessions };
}

describe("service.json auto-discovery, --clean mode, auto-resume, DAT attach, offload, and ./tui plugin", () => {
  // admits: boundary-io: proves service.json auto-discovery resolves live loopback daemon and rejects dead PIDs or non-loopback URLs
  test("auto-discovers live OpenCode V2 service.json and fails closed on stale PID or non-loopback URL", () => {
    const root = makeTempDir("tpt-svc-");
    const stateDir = join(root, "state", "opencode");
    mkdirSync(stateDir, { recursive: true });
    const svcFile = join(stateDir, "service.json");

    writeFileSync(
      svcFile,
      JSON.stringify({ url: "http://127.0.0.1:49374", pid: process.pid, password: "live-service-pw" }),
    );
    const env = { XDG_STATE_HOME: join(root, "state") };
    expect(discoverLocalOpenCodeServer(env)).toEqual({
      url: "http://127.0.0.1:49374",
      password: "live-service-pw",
    });

    // CLI config + plugin server resolution pick up service.json with zero OPENCODE_SERVER_URL
    const cliResolved = resolveLocalServerConfig(parseCliArgs(["cloud"]), root, env);
    expect(cliResolved).toEqual({ url: "http://127.0.0.1:49374", password: "live-service-pw" });
    expect(resolvePluginLocalServer({}, env)).toEqual({ url: "http://127.0.0.1:49374", password: "live-service-pw" });

    // Explicit OPENCODE_SERVER_URL overrides service.json
    expect(
      resolveLocalServerConfig(parseCliArgs(["cloud"]), root, {
        ...env,
        OPENCODE_SERVER_URL: "http://127.0.0.1:4096",
        OPENCODE_PASSWORD: "explicit-pw",
      }),
    ).toEqual({ url: "http://127.0.0.1:4096", password: "explicit-pw" });

    // Stale/dead PID is rejected
    writeFileSync(svcFile, JSON.stringify({ url: "http://127.0.0.1:49374", pid: 9999999, password: "pw" }));
    expect(discoverLocalOpenCodeServer(env)).toBeNull();

    // Non-loopback URL is rejected
    writeFileSync(svcFile, JSON.stringify({ url: "https://evil.example:4096", pid: process.pid, password: "pw" }));
    expect(discoverLocalOpenCodeServer(env)).toBeNull();

    // Empty env never leaks host ~/.local/state/opencode/service.json
    expect(discoverLocalOpenCodeServer({})).toBeNull();
  });

  // admits: integration: pins --clean push from detached HEAD + dirty secret-bearing checkout and proves pull leaves local dirty files untouched
  test("--clean push resolves origin default branch (never 'HEAD') and clean pull preserves local dirty worktree", async () => {
    const root = makeTempDir("tpt-clean-");
    const { repo, mainSha } = await createDetachedDirtyRepo(root);
    const sid = parseSessionId("ses_01cleandetached000000000001");

    const captured = await captureWorkspace({ cwd: repo, clean: true });
    expect(captured.repo.branch).toBe("main");
    expect(captured.repo.base_sha).toBe(parseCommitSha(mainSha));
    expect(captured.repo.head_sha).toBe(parseCommitSha(mainSha));
    expect(captured.git_bundle).toBeNull();
    expect(captured.worktree_patch).toBe("");
    expect(captured.untracked_archive).toBeNull();

    const localSrv = startMockOpenCodeServer({
      sessions: new Map([[sid, { info: { id: sid, title: "TPM strategy" }, messages: [{ role: "user", text: "t1" }] }]]),
      activeIds: new Set([sid]),
      interruptReturnsTrue: true,
    });
    const remoteSrv = startMockOpenCodeServer({ sessions: new Map() });
    let capturedRemoteBundle: unknown = null;

    const pushRes = await teleportPush({
      sessionId: sid,
      localDir: repo,
      localServer: { url: localSrv.url },
      remote: { url: remoteSrv.url, directory: "", transport: "local" },
      clean: true,
      transport: {
        kind: "local",
        pushBundle: async (b) => {
          capturedRemoteBundle = b;
          await new OpenCodeServerClient({ url: remoteSrv.url }).importSession(b.session, "/remote");
          return {
            sessionId: sid,
            remoteUrl: remoteSrv.url,
            remoteDirectory: "/remote",
            headSha: b.repo.head_sha,
            leaseId: b.lease.lease_id,
            transport: "local",
            attachCommand: ["opencode", "--server", remoteSrv.url, "--session", sid],
          };
        },
        pullBundle: async () => {
          const b = capturedRemoteBundle as {
            version: "teleport-bundle@1";
            repo: { remote_url: string | null; branch: string; base_sha: string; head_sha: string };
            lease: { lease_id: string; from_host: string; issued_at: string };
          };
          return {
            ...b,
            git_bundle: null,
            worktree_patch: "",
            untracked_archive: null,
            session: {
              info: { id: sid, title: "TPM strategy" },
              messages: [
                { role: "user", text: "t1" },
                { role: "assistant", text: "remote-continued" },
              ],
            },
          } as never;
        },
        remoteStatus: async () => {
          throw new Error("unused");
        },
      },
    });

    expect(pushRes.clean).toBe(true);
    expect(pushRes.branch).toBe("main");
    expect(pushRes.resumed).toBe(true);
    expect(remoteSrv.prompted).toHaveLength(1);
    expect(remoteSrv.prompted[0]!.sessionId).toBe(sid);

    const lease = readSessionLease((await inspectRepo(repo)).gitDir, sid);
    expect(lease?.workspace_mode).toBe("clean");

    // Mutate local dirty file further while session is in cloud — clean pull MUST NOT fail or overwrite it
    writeFileSync(join(repo, "local-notes.txt"), "edited locally while in cloud\n");

    const pullRes = await teleportPull({
      sessionId: sid,
      localDir: repo,
      localServer: { url: localSrv.url },
      transport: {
        kind: "local",
        pushBundle: async () => {
          throw new Error("unused");
        },
        pullBundle: async () => ({
          version: "teleport-bundle@1",
          repo: { remote_url: null, branch: "main", base_sha: mainSha, head_sha: mainSha },
          git_bundle: null,
          worktree_patch: "",
          untracked_archive: null,
          session: {
            info: { id: sid, title: "TPM strategy" },
            messages: [
              { role: "user", text: "t1" },
              { role: "assistant", text: "remote-continued" },
            ],
          },
          lease: { lease_id: "tpt_remote00000001", from_host: "cloud", issued_at: new Date().toISOString() },
        }) as never,
        remoteStatus: async () => {
          throw new Error("unused");
        },
      },
    });

    expect(pullRes.clean).toBe(true);
    expect(pullRes.messageCount).toBe(2);
    expect(readFileSync(join(repo, "app.ts"), "utf8")).toBe("export const v = 999;\n");
    expect(readFileSync(join(repo, "local-notes.txt"), "utf8")).toBe("edited locally while in cloud\n");
    expect(readFileSync(join(repo, ".env"), "utf8")).toContain("TESTONLY9999");
    expect(localSrv.sessions.get(sid)?.messages).toHaveLength(2);
  });

  // admits: boundary-io: pins POST /v1/demeter/runs/:id/attach DAT minting without ever leaking token on stdout/dry-run
  test("CloudTransport.mintAttachToken and teleport attach --run mint fresh DAT via env only", async () => {
    const root = makeTempDir("tpt-attach-");
    const env = { XDG_CONFIG_HOME: join(root, "cfg") };
    const apiUrl = "https://api.sibylline.group";
    saveCloudCredential(apiUrl, { access_token: "sib_test_user_token", saved_at: new Date().toISOString() }, env);
    const runId = parseRunId("01M9A000000000000000000001");
    const sid = parseSessionId("ses_01attachrun0000000000001");

    const fetchMock = async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      expect(url).toBe(`${apiUrl}/v1/demeter/runs/${runId}/attach`);
      return Response.json({ token: "dat_secret_minted_value", expires_at: "2026-12-12T00:00:00Z" });
    };

    const cloud = new CloudTransport({ apiUrl, env, fetchFn: fetchMock });
    const minted = await cloud.mintAttachToken(runId);
    expect(minted.attach_password).toBe("dat_secret_minted_value");
    expect(minted.attach_url).toBe(`${apiUrl}/v1/demeter/runs/${runId}/opencode`);

    // CLI attach --run --dry-run never prints secret token
    const out: string[] = [];
    const err: string[] = [];
    const dryCode = await runCli(["attach", runId, "--session", sid, "--dry-run"], {
      stdout: (l) => out.push(l),
      stderr: (l) => err.push(l),
      env,
      fetchFn: fetchMock,
    });
    expect(dryCode).toBe(0);
    expect(err).toEqual([]);
    expect(out[0]).toBe(`opencode --server ${apiUrl}/v1/demeter/runs/${runId}/opencode --session ${sid}`);
    expect(out.join("\n")).not.toContain("dat_secret_minted_value");

    // Live attach passes minted DAT strictly to spawnAttach options
    let capturedPw: string | undefined;
    const liveCode = await runCli(["attach", runId, "--session", sid], {
      stdout: () => {},
      stderr: () => {},
      env,
      fetchFn: fetchMock,
      spawnAttach: async (opts) => {
        capturedPw = opts.password;
        return 0;
      },
    });
    expect(liveCode).toBe(0);
    expect(capturedPw).toBe("dat_secret_minted_value");
  });

  // admits: integration: proves listOffloadableSessions filters bus-filter sidecars and teleportOffload isolates per-session failures
  test("listOffloadableSessions filters internal sidecars and teleportOffload handles partial batch results", async () => {
    const root = makeTempDir("tpt-offload-");
    const { repo } = await createDetachedDirtyRepo(root);
    const s1 = parseSessionId("ses_01offload000000000000001");
    const s2 = parseSessionId("ses_01offload000000000000002");
    const sidecar = parseSessionId("ses_01offload000000000000003");
    const localSrv = startMockOpenCodeServer({
      sessions: new Map([
        [s1, { info: { id: s1, title: "Active TPM" }, messages: [] }],
        [s2, { info: { id: s2, title: "Idle Draft" }, messages: [] }],
        [sidecar, { info: { id: sidecar, title: "bus-filter:ses_parent" }, messages: [] }],
      ]),
      activeIds: new Set([s1]),
    });

    const list = await listOffloadableSessions({
      localServer: { url: localSrv.url },
      localDir: repo,
      currentSessionId: s2,
    });
    expect(list.map((s) => s.sessionId)).toEqual([s1, s2]);
    expect(list[0]!.active).toBe(true);
    expect(list[1]!.isCurrent).toBe(true);

    // Offload with clean: true succeeds on s1 while a missing session ID fails cleanly without aborting batch
    const env = { XDG_CONFIG_HOME: join(root, "cfg") };
    const apiUrl = "https://api.sibylline.group";
    saveCloudCredential(apiUrl, { access_token: "sib_tok", saved_at: new Date().toISOString() }, env);
    await execGit(["remote", "set-url", "origin", "https://github.com/acme/demo.git"], { cwd: repo });
    const runId = "01M9A000000000000000000002";
    const remoteSrv = startMockOpenCodeServer({ sessions: new Map() });
    const out = await teleportOffload({
      sessionIds: [s1, "ses_01missing000000000000999"],
      localDir: repo,
      localServer: { url: localSrv.url },
      cloudApiUrl: apiUrl,
      clean: true,
      env,
      fetchFn: async () =>
        Response.json({
          run_id: runId,
          session_id: s1,
          status: "running",
          attach_url: remoteSrv.url,
          dat_token: "dat_offload_tok",
          dat_expires_at: "2026-12-12T00:00:00Z",
        }),
    });
    expect(out.succeeded).toHaveLength(1);
    expect(out.succeeded[0]!.sessionId).toBe(s1);
    expect(out.succeeded[0]!.resumed).toBe(true);
    expect(out.failed).toHaveLength(1);
    expect(out.failed[0]!.code).toBe("session_not_found");
  });

  // admits: integration: exercises native ./tui plugin slash registration, interactive menu, secret->clean fallback, progress events, and secret-free Rex handoff
  test("native ./tui plugin registers /teleport slash layer, handles secret->clean recovery, and keeps Rex argv secret-free", async () => {
    expect(parseSlashTeleportArgs("").action).toBe("menu");
    expect(parseSlashTeleportArgs("cloud --clean --bg --pause")).toMatchObject({
      action: "push",
      invokedAs: "cloud",
      clean: true,
      background: true,
      pause: true,
    });
    expect(parseSlashTeleportArgs("offload --all --clean")).toMatchObject({
      action: "offload",
      all: true,
      clean: true,
    });

    const rexArgs = buildRexAttachArgs(
      { sessionId: "ses_0123456789abcdef", runId: "01M9A000000000000000000003", directory: "/repo" },
      { REX_SERVER: "main", PATH: "" },
    );
    expect(rexArgs).toContain("-S");
    expect(rexArgs).toContain("run");
    expect(rexArgs).not.toContain("--env");
    expect(rexArgs.join(" ")).not.toContain("OPENCODE_PASSWORD");
    expect(buildSelfAttachCommand({ sessionId: "ses_0123456789abcdef", runId: "01M9A000000000000000000003" }, { PATH: "" })).toContain("--run");
    expect(buildSelfAttachCommand({ sessionId: "ses_0123456789abcdef", remoteUrl: "rex://devbox" }, { PATH: "" })).not.toContain("--remote");

    // Mount native TUI plugin with a fake Plugin.Context and verify slash command + progress + secret->clean recovery
    const toasts: Array<{ title?: string; message: string; variant?: string }> = [];
    const registeredCommands: Array<{ id?: string; slash?: { name: string; arguments?: true }; run: (input?: string) => unknown }> = [];
    const pushCalls: Array<Record<string, unknown>> = [];
    let progressHandler: ((ev: { data: Record<string, unknown> }) => void) | undefined;
    let leaseBlockedHandler: ((ev: { data: Record<string, unknown> }) => void) | undefined;
    const dataEventHandlers = new Map<string, (ev: unknown) => void>();
    const syncOps: string[] = [];

    const fakeContext = {
      options: {},
      location: { directory: "/repo" },
      app: { version: "2.5.1", channel: "latest" },
      theme: { text: { base: "#fff", muted: "#888" } },
      storage: {
        memory: (_key: string, opts: { initial: Record<string, unknown> }) => {
          const state = opts.initial;
          return [state, (fn: (d: Record<string, unknown>) => void) => fn(state)];
        },
        store: (_key: string, opts: { initial: object }) => [opts.initial, async () => {}],
      },
      data: {
        on: (type: string, handler: (ev: unknown) => void) => {
          dataEventHandlers.set(type, handler);
          return () => dataEventHandlers.delete(type);
        },
        location: { default: () => ({ directory: "/repo" }) },
        session: {
          get: () => ({ id: "ses_01tui00000000000000001", location: { directory: "/repo" } }),
          invalidate: (id: string) => {
            syncOps.push(`session.invalidate:${id}`);
          },
          sync: async (id: string) => {
            syncOps.push(`session.sync:${id}`);
          },
          message: {
            invalidate: (id: string) => {
              syncOps.push(`message.invalidate:${id}`);
            },
            sync: async (id: string) => {
              syncOps.push(`message.sync:${id}`);
            },
          },
        },
      },
      client: {
        rpc: () => ({
          events: {
            on: (name: string, fn: (ev: { data: Record<string, unknown> }) => void) => {
              if (name === "progress") progressHandler = fn;
              if (name === "lease_blocked") leaseBlockedHandler = fn;
              return () => {};
            },
          },
          sessions: async () => ({
            directory: "/repo",
            branch: "HEAD",
            head_sha: "a".repeat(40),
            dirty_count: 25,
            detached: true,
            cloud_authenticated: true,
            cloud_api_url: "https://api.sibylline.group",
            leases: { version: 1, sessions: {} },
            sessions: [],
          }),
          push: async (input: Record<string, unknown>) => {
            pushCalls.push(input);
            if (!input["clean"]) {
              throw { message: "Refused .env", data: { code: "secret_detected" } };
            }
            return {
              session_id: "ses_01tui00000000000000001",
              run_id: "01M9TUIRUN0000000000000001",
              lease_id: "tpt_0123456789abcdef",
              branch: "main",
              head_sha: "a".repeat(40),
              remote_url: "https://api.sibylline.group/v1/demeter/runs/01M9TUIRUN0000000000000001/opencode",
              remote_directory: "",
              transport: "cloud",
              attach_command: ["opencode"],
              resumed: true,
              clean: true,
            };
          },
          pull: async () => ({
            session_id: "ses_01tui00000000000000001",
            lease_id: "tpt_0123456789abcdef",
            branch: "main",
            head_sha: "a".repeat(40),
            message_count: 4,
            clean: true,
            resumed: true,
            model_remap: {
              from: { id: "gemini-4-hydrogen", providerID: "opencode", variant: "xhigh" },
              to: { id: "gemini-4-hydrogen", providerID: "google", variant: "xhigh" },
            },
          }),
        }),
      },
      keymap: {
        layer: (factory: () => { commands?: typeof registeredCommands }) => {
          const layer = factory();
          if (layer.commands) registeredCommands.push(...layer.commands);
        },
      },
      ui: {
        router: { current: () => ({ type: "session", sessionID: "ses_01tui00000000000000001" }) },
        tabs: { enabled: () => false, list: () => [] },
        toast: { show: (t: { title?: string; message: string; variant?: string }) => toasts.push(t) },
        dialog: {
          confirm: async () => true,
          select: async () => "bg",
        },
        slot: () => () => {},
      },
    } as unknown as Plugin.Context;

    const plugin = createTeleportTuiPlugin();
    expect(plugin.id).toBe("opencode-teleport.tui");
    const cleanup = await plugin.setup(fakeContext);

    const slashCmd = registeredCommands.find((c) => c.slash?.name === "teleport");
    expect(slashCmd).toBeDefined();
    expect(slashCmd?.slash?.arguments).toBe(true);

    // Emit live progress event -> toast
    progressHandler?.({ data: { message: "Cloud sandbox: forking…", run_id: "01M9TUIRUN0000000000000001" } });
    expect(toasts.some((t) => t.message.includes("forking"))).toBe(true);

    // Emit lease_blocked event -> actionable warning toast for vacated session prompt rejection
    leaseBlockedHandler?.({
      data: {
        session_id: "ses_01tui00000000000000001",
        state: "handed_off",
        run_id: "01M9TUIRUN0000000000000001",
        message: "Session ses_01tui00000000000000001 is handed_off. Run /teleport attach or /teleport pull before writing here.",
      },
    });
    expect(
      toasts.some(
        (t) => t.variant === "warning" && t.title === "Session is in Cloud" && t.message.includes("/teleport pull"),
      ),
    ).toBe(true);

    // `/teleport cloud --bg` hits secret_detected -> confirms clean retry -> succeeds!
    await slashCmd!.run("cloud --bg");
    expect(pushCalls).toHaveLength(2);
    expect(pushCalls[0]!["clean"]).toBe(false);
    expect(pushCalls[1]!["clean"]).toBe(true);
    expect(toasts.some((t) => t.variant === "success" && t.message.includes("clean checkout"))).toBe(true);

    // `/teleport pull` invalidates both session & message caches BEFORE syncing (clears session.created complete-empty state)
    await slashCmd!.run("pull");
    expect(syncOps).toEqual([
      "session.invalidate:ses_01tui00000000000000001",
      "message.invalidate:ses_01tui00000000000000001",
      "session.sync:ses_01tui00000000000000001",
      "message.sync:ses_01tui00000000000000001",
    ]);
    expect(
      toasts.some(
        (t) =>
          t.variant === "success" &&
          t.message.includes("opencode/gemini-4-hydrogen (xhigh) -> google/gemini-4-hydrogen (xhigh)"),
      ),
    ).toBe(true);

    // External replace-import (`session.deleted` -> `session.created`, e.g. CLI pull or another pane) triggers invalidate+sync
    syncOps.length = 0;
    dataEventHandlers.get("session.created")?.({ data: { sessionID: "ses_01brandnew000000000001" } });
    await Promise.resolve();
    expect(syncOps).toEqual([]);

    dataEventHandlers.get("session.deleted")?.({ data: { sessionID: "ses_01reimport000000000001" } });
    dataEventHandlers.get("session.created")?.({ data: { sessionID: "ses_01reimport000000000001" } });
    await Promise.resolve();
    expect(syncOps).toEqual([
      "session.invalidate:ses_01reimport000000000001",
      "message.invalidate:ses_01reimport000000000001",
      "session.sync:ses_01reimport000000000001",
      "message.sync:ses_01reimport000000000001",
    ]);

    if (typeof cleanup === "function") await cleanup();
  });

  // admits: integration: proves server prompt hook emits lease_blocked RPC event before blocking writes to a handed-off session
  test("server prompt hook emits lease_blocked before rejecting a handed-off session", async () => {
    const root = makeTempDir("tpt-prompt-guard-");
    const { repo, mainSha } = await createDetachedDirtyRepo(root);
    const sid = parseSessionId("ses_01guarded000000000000001");
    const runId = parseRunId("01M9A000000000000000000009");
    const { gitDir } = await inspectRepo(repo);

    // Put the session into handed_off state in the repo's real lease store
    const { beginLocalHandoff, commitLocalHandoff, generateLeaseId, generateOpToken, isTeleportError } =
      await import("../../src/core/index");
    const { mutateSessionLease } = await import("../../src/git/index");
    const op = generateOpToken();
    const now = "2026-12-11T12:00:00.000Z";
    await mutateSessionLease(gitDir, sid, (cur) => ({
      next: commitLocalHandoff(beginLocalHandoff(cur, { sessionId: sid, opToken: op, nowIso: now }), {
        sessionId: sid,
        opToken: op,
        leaseId: generateLeaseId(),
        fromHost: "test-host",
        remote: {
          url: `https://api.sibylline.group/v1/demeter/runs/${runId}/opencode`,
          directory: "",
          transport: "cloud",
          runId,
        },
        handoffHeadSha: parseCommitSha(mainSha),
        handoffFingerprint: "fp-guard",
        nowIso: now,
      }),
      result: undefined,
    }));

    let promptHook: ((ev: { sessionID: string }) => Promise<void>) | undefined;
    const emitted: Array<{ readonly name: string; readonly payload: Record<string, unknown> }> = [];

    const plugin = createTeleportPlugin();
    const cleanup = await plugin.setup({
      options: {},
      location: { directory: repo },
      session: {
        hook: async (name: string, fn: (ev: { sessionID: string }) => Promise<void>) => {
          if (name === "prompt") promptHook = fn;
          return { dispose: async () => {} };
        },
      },
      rpc: {
        register: async () => ({
          dispose: async () => {},
          events: {
            emit: async (name: string, payload: Record<string, unknown>) => {
              emitted.push({ name, payload });
            },
          },
        }),
      },
    } as never);

    expect(promptHook).toBeDefined();
    let caught: unknown;
    try {
      await promptHook!({ sessionID: sid });
    } catch (err) {
      caught = err;
    }

    expect(isTeleportError(caught) && caught.code === "lease_handed_off").toBe(true);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.name).toBe("lease_blocked");
    expect(emitted[0]!.payload).toMatchObject({
      session_id: sid,
      state: "handed_off",
      run_id: runId,
    });

    if (typeof cleanup === "function") await cleanup();
  });
});
