import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runCli } from "../../src/cli/index";
import { isTeleportError, parseSessionId, type SessionId } from "../../src/core/index";
import { teleportPull, teleportPush } from "../../src/engine/index";
import { execGit, inspectRepo, readSessionLease } from "../../src/git/index";
import { OpenCodeServerClient } from "../../src/opencode/index";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const TMP_BASE = realpathSync(tmpdir());

const hasOpencode = Bun.which("opencode") !== null;
const requireE2e = process.env["REQUIRE_OPENCODE_E2E"] === "1";

interface LiveServer {
  readonly proc: Bun.Subprocess;
  readonly url: string;
  readonly password: string;
  readonly authHeader: string;
  readonly repo: string;
  readonly client: OpenCodeServerClient;
}

const activeServers: LiveServer[] = [];
const tempDirs: string[] = [];

function pickFreePort(): number {
  const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") });
  const port = srv.port;
  srv.stop(true);
  if (port === undefined) throw new Error("Failed to allocate ephemeral port");
  return port;
}

async function createLinkedPair(root: string): Promise<{ readonly local: string; readonly remote: string }> {
  const origin = join(root, "origin.git");
  const local = join(root, "local");
  const remote = join(root, "remote");
  mkdirSync(origin, { recursive: true });
  await execGit(["init", "--bare", "-b", "main"], { cwd: origin });
  await execGit(["clone", origin, local], { cwd: root });
  await execGit(["config", "user.email", "dev@example.com"], { cwd: local });
  await execGit(["config", "user.name", "Dev"], { cwd: local });
  writeFileSync(join(local, "app.ts"), "export const version = 1;\n");
  writeFileSync(join(local, "readme.txt"), "initial\n");
  await execGit(["add", "."], { cwd: local });
  await execGit(["commit", "-m", "initial commit"], { cwd: local });
  await execGit(["push", "-u", "origin", "main"], { cwd: local });

  await execGit(["clone", origin, remote], { cwd: root });
  await execGit(["config", "user.email", "dev@example.com"], { cwd: remote });
  await execGit(["config", "user.name", "Dev"], { cwd: remote });
  return { local, remote };
}

async function startOpencodeServer(opts: {
  readonly root: string;
  readonly name: string;
  readonly repo: string;
  readonly password: string;
  readonly loadPlugin?: boolean;
  readonly extraEnv?: Record<string, string>;
}): Promise<LiveServer> {
  const port = pickFreePort();
  const home = join(opts.root, `oc-${opts.name}`);
  for (const d of ["data", "config/opencode", "state", "cache"]) {
    mkdirSync(join(home, d), { recursive: true });
  }
  if (opts.loadPlugin) {
    writeFileSync(
      join(home, "config/opencode/opencode.json"),
      JSON.stringify({ plugins: [REPO_ROOT] }, null, 2),
    );
  }

  const env: Record<string, string | undefined> = {
    ...process.env,
    XDG_DATA_HOME: join(home, "data"),
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_STATE_HOME: join(home, "state"),
    XDG_CACHE_HOME: join(home, "cache"),
    OPENCODE_DB: join(home, "data", "opencode.db"),
    OPENCODE_SERVER_PASSWORD: opts.password,
    ...opts.extraEnv,
  };
  delete env["OPENCODE_SERVER_URL"];

  const proc = Bun.spawn(["opencode", "serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: opts.repo,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });

  const url = `http://127.0.0.1:${port}`;
  const authHeader = `Basic ${Buffer.from(`opencode:${opts.password}`).toString("base64")}`;
  const client = new OpenCodeServerClient({ url, password: opts.password });
  const srv: LiveServer = { proc, url, password: opts.password, authHeader, repo: opts.repo, client };
  activeServers.push(srv);

  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${url}/api/info`, { headers: { Authorization: authHeader } });
      if (r.ok) break;
    } catch {}
    await Bun.sleep(100);
  }

  if (opts.loadPlugin) {
    let loaded = false;
    for (let i = 0; i < 50; i++) {
      const r = await fetch(`${url}/api/plugin?directory=${encodeURIComponent(opts.repo)}`, {
        headers: { Authorization: authHeader },
      });
      if (r.ok) {
        const body = (await r.json()) as { data?: Array<{ id: string; state?: { status?: string } }> };
        if (body.data?.some((p) => p.id === "opencode-teleport" && p.state?.status === "active")) {
          loaded = true;
          break;
        }
      }
      await Bun.sleep(100);
    }
    if (!loaded) throw new Error(`Plugin opencode-teleport failed to become active on ${opts.name}`);
  }

  return srv;
}

async function createSessionWithTurns(srv: LiveServer, title: string, commands: readonly string[]): Promise<SessionId> {
  const createRes = await fetch(`${srv.url}/api/session?directory=${encodeURIComponent(srv.repo)}`, {
    method: "POST",
    headers: { "content-type": "application/json", Authorization: srv.authHeader },
    body: JSON.stringify({ title }),
  });
  expect(createRes.status).toBe(200);
  const created = (await createRes.json()) as { data: { id: string } };
  const sid = parseSessionId(created.data.id);

  for (const command of commands) {
    const res = await fetch(`${srv.url}/api/session/${sid}/shell?directory=${encodeURIComponent(srv.repo)}`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: srv.authHeader },
      body: JSON.stringify({ command }),
    });
    expect(res.status).toBe(204);
    await srv.client.quiesce(sid, srv.repo);
  }
  return sid;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv !== undefined) {
      srv.proc.kill();
      await srv.proc.exited;
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

const e2eTest = hasOpencode || requireE2e ? test : test.skip;

describe("live two-server opencode serve round-trip E2E", () => {
  // admits: integration: spins two real opencode serve instances + git repos via standalone CLI proving lossless local->remote->local round-trip
  e2eTest(
    "CLI lossless round-trip across two live opencode serve instances (commits, staged/unstaged/untracked, multi-turn transcript)",
    async () => {
      const root = mkdtempSync(`${TMP_BASE}/tpt-e2e-cli-`);
      tempDirs.push(root);
      const { local, remote } = await createLinkedPair(root);
      const srv1 = await startOpencodeServer({ root, name: "local", repo: local, password: "local-pw-1" });
      const srv2 = await startOpencodeServer({ root, name: "remote", repo: remote, password: "remote-pw-2" });

      // 1. Create multi-turn session on local server + unpushed commit + staged/unstaged/untracked edits
      const sid = await createSessionWithTurns(srv1, "Live Round-Trip Session", [
        "echo local-turn-1",
        "echo local-turn-2",
      ]);

      await execGit(["checkout", "-b", "feat/e2e-roundtrip"], { cwd: local });
      writeFileSync(join(local, "local-commit.ts"), "export const fromLocal = 1;\n");
      await execGit(["add", "local-commit.ts"], { cwd: local });
      await execGit(["commit", "-m", "local unpushed commit"], { cwd: local });

      writeFileSync(join(local, "app.ts"), "export const version = 2;\n");
      await execGit(["add", "app.ts"], { cwd: local });
      writeFileSync(join(local, "readme.txt"), "dirty unstaged local\n");
      writeFileSync(join(local, "scratch.md"), "local untracked file\n");

      const localStatusPrePush = (await execGit(["status", "--porcelain=v1", "-uall"], { cwd: local })).stdout;

      // 2. Push via standalone CLI
      const pushOut: string[] = [];
      const pushErr: string[] = [];
      const pushCode = await runCli(
        [
          "push",
          "--session",
          sid,
          "--dir",
          local,
          "--server",
          srv1.url,
          "--password",
          srv1.password,
          "--remote",
          srv2.url,
          "--remote-password",
          srv2.password,
          "--remote-dir",
          remote,
          "--transport",
          "local",
          "--json",
        ],
        { stdout: (l) => pushOut.push(l), stderr: (l) => pushErr.push(l), env: {} },
      );
      expect(pushErr).toEqual([]);
      expect(pushCode).toBe(0);

      // Verify remote matches byte-for-byte after push
      expect((await execGit(["status", "--porcelain=v1", "-uall"], { cwd: remote })).stdout).toBe(localStatusPrePush);
      const remoteExportMid = await srv2.client.exportSession(sid, remote);
      expect(remoteExportMid.info.id).toBe(sid);
      expect(remoteExportMid.messages.filter((m) => m["type"] === "shell")).toHaveLength(2);

      // 3. Continue work on remote: new turn + new commit + edit tracked + swap untracked file
      const turn3Res = await fetch(`${srv2.url}/api/session/${sid}/shell?directory=${encodeURIComponent(remote)}`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: srv2.authHeader },
        body: JSON.stringify({ command: "echo remote-turn-3" }),
      });
      expect(turn3Res.status).toBe(204);
      await srv2.client.quiesce(sid, remote);

      writeFileSync(join(remote, "remote-commit.ts"), "export const fromRemote = 2;\n");
      await execGit(["add", "remote-commit.ts"], { cwd: remote });
      await execGit(["commit", "-m", "remote continued commit"], { cwd: remote });
      writeFileSync(join(remote, "readme.txt"), "edited on remote\n");
      rmSync(join(remote, "scratch.md"));
      writeFileSync(join(remote, "remote-note.md"), "created on remote\n");

      const remoteStatusPrePull = (await execGit(["status", "--porcelain=v1", "-uall"], { cwd: remote })).stdout;
      const remoteHeadPrePull = (await inspectRepo(remote)).headSha;
      const remoteLogPrePull = (await execGit(["log", "--format=%H %s", "-n", "3"], { cwd: remote })).stdout;

      // 4. Pull back locally via CLI (auto-resolving remote URL & dir from local lease!)
      const pullOut: string[] = [];
      const pullErr: string[] = [];
      const pullCode = await runCli(
        [
          "pull",
          "--session",
          sid,
          "--dir",
          local,
          "--server",
          srv1.url,
          "--password",
          srv1.password,
          "--remote-password",
          srv2.password,
          "--json",
        ],
        { stdout: (l) => pullOut.push(l), stderr: (l) => pullErr.push(l), env: {} },
      );
      expect(pullErr).toEqual([]);
      expect(pullCode).toBe(0);

      // 5. Verify lossless round-trip locally: identical git status, commits, files, lease & full 3-turn transcript
      const localInfoAfter = await inspectRepo(local);
      expect(localInfoAfter.headSha).toBe(remoteHeadPrePull);
      expect((await execGit(["log", "--format=%H %s", "-n", "3"], { cwd: local })).stdout).toBe(remoteLogPrePull);
      expect((await execGit(["status", "--porcelain=v1", "-uall"], { cwd: local })).stdout).toBe(remoteStatusPrePull);
      expect(readFileSync(join(local, "readme.txt"), "utf8")).toBe("edited on remote\n");
      expect(readFileSync(join(local, "remote-note.md"), "utf8")).toBe("created on remote\n");

      const localLeaseAfter = readSessionLease(localInfoAfter.gitDir, sid);
      expect(localLeaseAfter?.state).toBe("local_active");

      const localTranscript = await srv1.client.exportSession(sid, local);
      expect(localTranscript.info.id).toBe(sid);
      const shellOutputs = localTranscript.messages
        .filter((m) => m["type"] === "shell")
        .map((m) => String((m["output"] as { output?: string } | undefined)?.output ?? "").trim());
      expect(shellOutputs).toEqual(["local-turn-1", "local-turn-2", "remote-turn-3"]);
    },
    30_000,
  );

  // admits: integration: proves OpenCode V2 plugin loading (/teleport command, RPC transport round-trip, prompt-hook split-brain refusal) on two live servers
  e2eTest(
    "OpenCode V2 plugin RPC round-trip, /teleport slash command, and prompt-admission split-brain lease refusal",
    async () => {
      const root = mkdtempSync(`${TMP_BASE}/tpt-e2e-rpc-`);
      tempDirs.push(root);
      const { local, remote } = await createLinkedPair(root);
      const srv1 = await startOpencodeServer({
        root,
        name: "local-plug",
        repo: local,
        password: "pw-a",
        loadPlugin: true,
        extraEnv: { TELEPORT_REMOTE_PASSWORD: "pw-b" },
      });
      const srv2 = await startOpencodeServer({
        root,
        name: "remote-plug",
        repo: remote,
        password: "pw-b",
        loadPlugin: true,
      });

      const sid = await createSessionWithTurns(srv1, "Plugin RPC Session", ["echo rpc-turn-1"]);

      // Verify plugin loads with server + tui + rpc features and exposes TeleportRpc.sessions/status
      const pluginListRes = await fetch(`${srv1.url}/api/plugin?directory=${encodeURIComponent(local)}`, {
        headers: { Authorization: srv1.authHeader },
      });
      const pluginList = (await pluginListRes.json()) as {
        data?: Array<{ id: string; features?: { server?: boolean; tui?: boolean; rpc?: boolean }; state?: { status?: string } }>;
      };
      const tptPlugin = pluginList.data?.find((p) => p.id === "opencode-teleport");
      expect(tptPlugin?.state?.status).toBe("active");
      expect(tptPlugin?.features?.server).toBe(true);
      expect(tptPlugin?.features?.tui).toBe(true);
      expect(tptPlugin?.features?.rpc).toBe(true);

      const sessionsRpc = (await srv1.client.callPluginRpc(
        "opencode-teleport",
        "sessions",
        { current_session_id: sid },
        local,
      )) as { branch: string; dirty_count: number; detached: boolean };
      expect(sessionsRpc.branch).toBe("main");
      expect(sessionsRpc.detached).toBe(false);

      // Write a real service.json for srv1 (zero localServerUrl plugin option, zero OPENCODE_SERVER_URL env!)
      // and prove server-side TeleportRpc.push + TeleportRpc.pull work end-to-end via auto-discovery!
      const svcDir = join(root, "oc-local-plug", "state", "opencode");
      mkdirSync(svcDir, { recursive: true });
      writeFileSync(
        join(svcDir, "service.json"),
        JSON.stringify({ url: srv1.url, pid: process.pid, password: srv1.password }),
      );

      // Dirty local workspace & push over pure HTTP Plugin RPC via server-side TeleportRpc.push (auto-discovering service.json!)
      writeFileSync(join(local, "app.ts"), "export const version = 99;\n");
      writeFileSync(join(local, "rpc-file.txt"), "sent via opencode plugin rpc\n");

      const pushed = (await srv1.client.callPluginRpc(
        "opencode-teleport",
        "push",
        {
          session_id: sid,
          remote_url: srv2.url,
          remote_dir: remote,
          transport: "rpc",
        },
        local,
      )) as { transport: string; session_id: string };
      expect(pushed.transport).toBe("rpc");
      expect(pushed.session_id).toBe(sid);
      expect(readFileSync(join(remote, "rpc-file.txt"), "utf8")).toBe("sent via opencode plugin rpc\n");

      // Split-brain guard 1: OpenCode prompt hook rejects prompt admission on vacated local session
      const blockedPrompt = await fetch(`${srv1.url}/api/session/${sid}/prompt?directory=${encodeURIComponent(local)}`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: srv1.authHeader },
        body: JSON.stringify({ text: "should be refused while handed off" }),
      });
      expect(blockedPrompt.status).toBe(500);

      // Split-brain guard 2: second unforced push while handed_off is refused with lease_conflict
      let conflictErr: unknown;
      try {
        await teleportPush({
          sessionId: sid,
          localDir: local,
          localServer: { url: srv1.url, password: srv1.password },
          remote: { url: srv2.url, password: srv2.password, directory: remote, transport: "rpc" },
        });
      } catch (e) {
        conflictErr = e;
      }
      expect(isTeleportError(conflictErr) && conflictErr.code === "lease_conflict").toBe(true);

      // Continue on remote and pull back over RPC transport
      const remoteTurnRes = await fetch(`${srv2.url}/api/session/${sid}/shell?directory=${encodeURIComponent(remote)}`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: srv2.authHeader },
        body: JSON.stringify({ command: "echo rpc-turn-2" }),
      });
      expect(remoteTurnRes.status).toBe(204);
      await srv2.client.quiesce(sid, remote);
      writeFileSync(join(remote, "rpc-file.txt"), "updated over rpc\n");

      const pulled = await teleportPull({
        sessionId: sid,
        localDir: local,
        localServer: { url: srv1.url, password: srv1.password },
        remote: { password: srv2.password },
      });
      expect(pulled.sessionId).toBe(sid);
      expect(readFileSync(join(local, "rpc-file.txt"), "utf8")).toBe("updated over rpc\n");

      const finalTranscript = await srv1.client.exportSession(sid, local);
      const outputs = finalTranscript.messages
        .filter((m) => m["type"] === "shell")
        .map((m) => String((m["output"] as { output?: string } | undefined)?.output ?? "").trim());
      expect(outputs).toEqual(["rpc-turn-1", "rpc-turn-2"]);
    },
    30_000,
  );

  // admits: integration: proves fail-closed secret-file refusal (preserving local_active lease, zero secret echo) and workspace divergence refusal
  e2eTest(
    "refuses secret files before transfer without echoing values and blocks pull on local divergence",
    async () => {
      const root = mkdtempSync(`${TMP_BASE}/tpt-e2e-sec-`);
      tempDirs.push(root);
      const { local, remote } = await createLinkedPair(root);
      const srv1 = await startOpencodeServer({ root, name: "sec-local", repo: local, password: "pw-1" });
      const srv2 = await startOpencodeServer({ root, name: "sec-remote", repo: remote, password: "pw-2" });

      const sid = await createSessionWithTurns(srv1, "Security Refusal Session", ["echo sec-turn-1"]);
      const fakeSecretVal = ["sk-ant-", "9XyZ8AbC7DeF6GhI5JkL4MnO3PqR2StU"].join("");
      writeFileSync(join(local, ".secret.env"), `ANTHROPIC_API_KEY=${fakeSecretVal}\n`);

      const errLines: string[] = [];
      const code = await runCli(
        [
          "push",
          "--session",
          sid,
          "--dir",
          local,
          "--server",
          srv1.url,
          "--password",
          srv1.password,
          "--remote",
          srv2.url,
          "--remote-password",
          srv2.password,
          "--remote-dir",
          remote,
          "--transport",
          "local",
        ],
        { stdout: () => {}, stderr: (l) => errLines.push(l), env: {} },
      );

      expect(code).toBe(4);
      const stderrText = errLines.join("\n");
      expect(stderrText).toContain("secret_detected");
      expect(stderrText).toContain(".secret.env");
      expect(stderrText).not.toContain(fakeSecretVal);

      // Local lease must have rolled back cleanly to local_active (SM1/SM3)
      const localGitDir = (await inspectRepo(local)).gitDir;
      expect(readSessionLease(localGitDir, sid)?.state).toBe("local_active");

      // Remove secret file, push succeeds -> mutate vacated local copy -> unforced pull refuses with workspace_diverged
      rmSync(join(local, ".secret.env"));
      const okCode = await runCli(
        [
          "push",
          "--session",
          sid,
          "--dir",
          local,
          "--server",
          srv1.url,
          "--password",
          srv1.password,
          "--remote",
          srv2.url,
          "--remote-password",
          srv2.password,
          "--remote-dir",
          remote,
          "--transport",
          "local",
        ],
        { stdout: () => {}, stderr: () => {}, env: {} },
      );
      expect(okCode).toBe(0);

      writeFileSync(join(local, "readme.txt"), "accidental local edit after handoff\n");
      const divergeErr: string[] = [];
      const pullCode = await runCli(
        [
          "pull",
          "--session",
          sid,
          "--dir",
          local,
          "--server",
          srv1.url,
          "--password",
          srv1.password,
          "--remote-password",
          srv2.password,
        ],
        { stdout: () => {}, stderr: (l) => divergeErr.push(l), env: {} },
      );
      expect(pullCode).toBe(5);
      expect(divergeErr.join("\n")).toContain("workspace_diverged");
      expect(readFileSync(join(local, "readme.txt"), "utf8")).toBe("accidental local edit after handoff\n");
    },
    30_000,
  );

  // admits: integration: proves live opencode serve GET /api/model + teleportPull remaps opencode/gemini-4-hydrogen to google/gemini-4-hydrogen and resets unsupported variants via POST /api/session/:id/model
  e2eTest(
    "remaps unavailable opencode/* cloud model to enabled local google/* provider on live opencode serve pull",
    async () => {
      const root = mkdtempSync(`${TMP_BASE}/tpt-e2e-model-`);
      tempDirs.push(root);
      const { local, remote } = await createLinkedPair(root);
      const srv = await startOpencodeServer({
        root,
        name: "model-local",
        repo: remote,
        password: "pw-model",
        extraEnv: {
          GOOGLE_GENERATIVE_AI_API_KEY: "dummy-e2e-probe-key",
          OPENCODE_API_KEY: "",
          ANTHROPIC_API_KEY: "",
          OPENAI_API_KEY: "",
        },
      });

      // Capture a valid OpenCode V2 session export shape from `remote` so `local` stays completely cold
      // (never queried before teleportPull), proving applyLocalModelResolution retries cold /api/model catalogs.
      const sid = await createSessionWithTurns(srv, "Cloud Model Remap Session", ["echo from-cloud"]);
      const exported = await srv.client.exportSession(sid, remote);
      await srv.client.deleteSession(sid, remote);
      const headSha = (await inspectRepo(local)).headSha;

      const makeTransport = (model: Record<string, unknown>) => ({
        kind: "local" as const,
        pushBundle: async () => {
          throw new Error("unused");
        },
        pullBundle: async () => ({
          version: "teleport-bundle@1" as const,
          repo: { remote_url: null, branch: "main", base_sha: headSha, head_sha: headSha },
          git_bundle: null,
          worktree_patch: "",
          untracked_archive: null,
          session: {
            info: { ...exported.info, model },
            messages: exported.messages,
          },
          lease: {
            lease_id: "tpt_livemodel00001" as never,
            from_host: "cloud-host",
            issued_at: new Date().toISOString(),
          },
        }),
        remoteStatus: async () => {
          throw new Error("unused");
        },
      });

      // 1. Remap opencode/gemini-4-hydrogen (xhigh) -> google/gemini-4-hydrogen (xhigh)
      const pulled = await teleportPull({
        sessionId: sid,
        localDir: local,
        localServer: { url: srv.url, password: srv.password },
        remote: { url: srv.url, directory: local, transport: "local" },
        force: true,
        transport: makeTransport({ id: "gemini-4-hydrogen", providerID: "opencode", variant: "xhigh" }),
      });
      expect(pulled.modelRemap).toEqual({
        from: { id: "gemini-4-hydrogen", providerID: "opencode", variant: "xhigh" },
        to: { id: "gemini-4-hydrogen", providerID: "google", variant: "xhigh" },
      });
      expect(pulled.modelWarning).toBeUndefined();
      const afterRemap = await srv.client.exportSession(sid, local);
      expect(afterRemap.info["model"]).toEqual({
        id: "gemini-4-hydrogen",
        providerID: "google",
        variant: "xhigh",
      });

      // 2. Drop unsupported variant on same provider -> OpenCode resets variant to "default"
      const pulledDrop = await teleportPull({
        sessionId: sid,
        localDir: local,
        localServer: { url: srv.url, password: srv.password },
        remote: { url: srv.url, directory: local, transport: "local" },
        force: true,
        transport: makeTransport({ id: "gemini-4-hydrogen", providerID: "google", variant: "bogus-tier" }),
      });
      expect(pulledDrop.modelRemap).toEqual({
        from: { id: "gemini-4-hydrogen", providerID: "google", variant: "bogus-tier" },
        to: { id: "gemini-4-hydrogen", providerID: "google" },
      });
      const afterDrop = await srv.client.exportSession(sid, local);
      expect(afterDrop.info["model"]).toEqual({
        id: "gemini-4-hydrogen",
        providerID: "google",
        variant: "default",
      });

      // 3. Pulling an interrupted session auto-resumes locally on live opencode serve (`POST /api/session/:id/prompt`)
      const interruptedTransport = {
        ...makeTransport({ id: "gemini-4-hydrogen", providerID: "opencode", variant: "default" }),
        pullBundle: async () => ({
          version: "teleport-bundle@1" as const,
          repo: { remote_url: null, branch: "main", base_sha: headSha, head_sha: headSha },
          git_bundle: null,
          worktree_patch: "",
          untracked_archive: null,
          session: {
            info: {
              ...exported.info,
              outcome: "interrupted",
              model: { id: "gemini-4-hydrogen", providerID: "opencode", variant: "default" },
            },
            messages: exported.messages,
          },
          lease: {
            lease_id: "tpt_livemodel00002" as never,
            from_host: "cloud-host",
            issued_at: new Date().toISOString(),
          },
        }),
      };
      const pulledResumed = await teleportPull({
        sessionId: sid,
        localDir: local,
        localServer: { url: srv.url, password: srv.password },
        remote: { url: srv.url, directory: local, transport: "local" },
        force: true,
        transport: interruptedTransport,
      });
      expect(pulledResumed.resumed).toBe(true);
      await srv.client.quiesce(sid, local);
      const afterResume = await srv.client.exportSession(sid, local);
      expect(JSON.stringify(afterResume.messages)).toContain("Continue your in-progress task");
    },
    30_000,
  );
});
