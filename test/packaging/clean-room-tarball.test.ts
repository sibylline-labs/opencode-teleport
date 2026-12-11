// admits: integration: proves npm-pack tarball installs cleanly in an isolated directory and executes every README.md CLI command verbatim
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseSessionId, type SessionExportPayload, type SessionId } from "../../src/core/index";
import { execGit, inspectRepo, readSessionLease } from "../../src/git/index";
import { OpenCodeServerClient } from "../../src/opencode/index";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const TMP_BASE = realpathSync(tmpdir());
const PKG_VERSION = (JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as { version: string }).version;

const hasOpencode = Bun.which("opencode") !== null;
const requireE2e = process.env["REQUIRE_OPENCODE_E2E"] === "1";
const liveOpencodeTest = hasOpencode || requireE2e ? test : test.skip;

interface SpawnResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function runCmd(
  argv: readonly string[],
  opts: {
    readonly cwd: string;
    readonly env?: Record<string, string | undefined>;
    readonly stdinText?: string;
  },
): Promise<SpawnResult> {
  const proc = Bun.spawn([...argv], {
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    stdin: opts.stdinText !== undefined ? new TextEncoder().encode(opts.stdinText) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

function extractReadmeQuickstartCommands(readmeText: string): readonly string[] {
  const startMarker = "<!-- readme-cli-quickstart:start -->";
  const endMarker = "<!-- readme-cli-quickstart:end -->";
  const startIdx = readmeText.indexOf(startMarker);
  const endIdx = readmeText.indexOf(endMarker);
  if (startIdx < 0 || endIdx < 0 || endIdx <= startIdx) {
    throw new Error("README.md is missing readme-cli-quickstart markers");
  }
  const section = readmeText.slice(startIdx + startMarker.length, endIdx);
  const fenceMatch = /```bash\n([\s\S]*?)```/.exec(section);
  if (!fenceMatch) {
    throw new Error("README.md readme-cli-quickstart block is missing a ```bash fence");
  }
  const commands: string[] = [];
  let current = "";
  for (const rawLine of fenceMatch[1]!.split("\n")) {
    const trimmed = rawLine.trim();
    if (current.length === 0 && (trimmed.length === 0 || trimmed.startsWith("#"))) continue;
    current = current.length === 0 ? rawLine : `${current}\n${rawLine}`;
    if (!trimmed.endsWith("\\")) {
      commands.push(current);
      current = "";
    }
  }
  if (current.length > 0) commands.push(current);
  return commands;
}

async function createLinkedGitPair(root: string): Promise<{ readonly local: string; readonly remote: string }> {
  const origin = join(root, "origin.git");
  const local = join(root, "local");
  const remote = join(root, "remote");
  mkdirSync(origin, { recursive: true });
  await execGit(["init", "--bare", "-b", "main"], { cwd: origin });
  await execGit(["clone", origin, local], { cwd: root });
  await execGit(["config", "user.email", "dev@example.com"], { cwd: local });
  await execGit(["config", "user.name", "Dev"], { cwd: local });
  writeFileSync(join(local, "app.ts"), "export const version = 1;\n");
  writeFileSync(join(local, "notes.txt"), "initial\n");
  await execGit(["add", "."], { cwd: local });
  await execGit(["commit", "-m", "initial commit"], { cwd: local });
  await execGit(["push", "-u", "origin", "main"], { cwd: local });

  await execGit(["clone", origin, remote], { cwd: root });
  await execGit(["config", "user.email", "dev@example.com"], { cwd: remote });
  await execGit(["config", "user.name", "Dev"], { cwd: remote });
  return { local, remote };
}

function startHttpProtocolServer(initial: Map<string, SessionExportPayload>, password: string) {
  const sessions = new Map(initial);
  const expectedAuth = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (req.headers.get("authorization") !== expectedAuth) {
        return new Response("Unauthorized", { status: 401 });
      }
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname === "/api/info") {
        return Response.json({ version: "2.3.2", hostname: "cleanroom-host", pid: process.pid });
      }
      if (req.method === "POST" && /^\/api\/session\/[^/]+\/interrupt$/.test(url.pathname)) {
        return Response.json({ interrupted: false });
      }
      if (req.method === "POST" && /^\/api\/experimental\/session\/[^/]+\/wait$/.test(url.pathname)) {
        return new Response(null, { status: 204 });
      }
      const exp = /^\/api\/experimental\/session\/([^/]+)\/export$/.exec(url.pathname);
      if (req.method === "GET" && exp) {
        const found = sessions.get(exp[1]!);
        if (!found) return Response.json({ error: "SessionNotFoundError" }, { status: 404 });
        return Response.json({ data: found });
      }
      const del = /^\/api\/session\/([^/]+)$/.exec(url.pathname);
      if (req.method === "DELETE" && del) {
        sessions.delete(del[1]!);
        return new Response(null, { status: 204 });
      }
      if (req.method === "POST" && url.pathname === "/api/experimental/session/import") {
        const body = (await req.json()) as {
          info: SessionExportPayload["info"];
          messages: SessionExportPayload["messages"];
        };
        if (sessions.has(body.info.id)) {
          return Response.json({ error: "ConflictError" }, { status: 409 });
        }
        sessions.set(body.info.id, { info: body.info, messages: body.messages });
        return Response.json({ data: { id: body.info.id } });
      }
      return new Response("Not Found", { status: 404 });
    },
  });
  return { server, url: `http://127.0.0.1:${server.port}`, sessions };
}

function pickFreePort(): number {
  const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") });
  const port = srv.port;
  srv.stop(true);
  if (port === undefined) throw new Error("Failed to allocate ephemeral port");
  return port;
}

describe("clean-room npm-pack tarball and verbatim README CLI verification", () => {
  let sandboxRoot = "";
  let consumerDir = "";
  let binDir = "";
  const extraDirs: string[] = [];
  const liveProcs: Bun.Subprocess[] = [];
  const httpServers: Array<ReturnType<typeof Bun.serve>> = [];

  beforeAll(async () => {
    sandboxRoot = mkdtempSync(join(TMP_BASE, "tpt-cleanroom-"));
    const packDir = join(sandboxRoot, "pack");
    consumerDir = join(sandboxRoot, "consumer");
    mkdirSync(packDir, { recursive: true });
    mkdirSync(consumerDir, { recursive: true });

    const packed = await runCmd(["npm", "pack", "--ignore-scripts", "--pack-destination", packDir], {
      cwd: REPO_ROOT,
    });
    if (packed.exitCode !== 0) {
      throw new Error(`npm pack failed (${packed.exitCode}): ${packed.stderr}`);
    }
    const tgzName = packed.stdout
      .trim()
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.endsWith(".tgz"))
      .at(-1);
    if (!tgzName) {
      throw new Error(`npm pack did not report a .tgz filename: ${packed.stdout}`);
    }

    writeFileSync(
      join(consumerDir, "package.json"),
      JSON.stringify({ name: "clean-room-consumer", private: true, type: "module" }, null, 2),
    );
    const installed = await runCmd(["bun", "add", "--ignore-scripts", join(packDir, tgzName)], {
      cwd: consumerDir,
    });
    if (installed.exitCode !== 0) {
      throw new Error(`bun add tarball failed (${installed.exitCode}): ${installed.stderr}`);
    }
    binDir = join(consumerDir, "node_modules", ".bin");
  }, 60_000);

  afterEach(async () => {
    while (liveProcs.length > 0) {
      const p = liveProcs.pop();
      if (p !== undefined) {
        p.kill();
        await p.exited;
      }
    }
    while (httpServers.length > 0) {
      httpServers.pop()?.stop(true);
    }
    while (extraDirs.length > 0) {
      const d = extraDirs.pop();
      if (d !== undefined) rmSync(d, { recursive: true, force: true });
    }
  });

  afterAll(() => {
    if (sandboxRoot.length > 0) {
      rmSync(sandboxRoot, { recursive: true, force: true });
    }
  });

  // admits: boundary-io: proves packed tarball resolves all package exports and installed bin symlinks outside the repo checkout
  test("installed tarball resolves ., ./rpc, ./core, ./cli exports and matches package.json version", async () => {
    const check = await runCmd(
      [
        "bun",
        "-e",
        [
          'const root = await import("@sibylline-labs/opencode-teleport");',
          'const tui = await import("@sibylline-labs/opencode-teleport/tui");',
          'const rpc = await import("@sibylline-labs/opencode-teleport/rpc");',
          'const core = await import("@sibylline-labs/opencode-teleport/core");',
          'const cli = await import("@sibylline-labs/opencode-teleport/cli");',
          'if (typeof root.default !== "object" || typeof tui.default !== "object" || typeof rpc.TeleportRpc !== "object") throw new Error("missing plugin exports");',
          'if (typeof core.parseTeleportBundle !== "function" || typeof cli.runCli !== "function") throw new Error("missing core/cli exports");',
          'console.log(JSON.stringify({ version: cli.CLI_VERSION, ok: true }));',
        ].join(" "),
      ],
      { cwd: consumerDir },
    );
    expect(check.exitCode).toBe(0);
    expect(JSON.parse(check.stdout.trim())).toEqual({ version: PKG_VERSION, ok: true });

    const binVersion = await runCmd([join(binDir, "teleport"), "--version"], { cwd: consumerDir });
    expect(binVersion.exitCode).toBe(0);
    expect(binVersion.stdout.trim()).toBe(PKG_VERSION);

    const aliasHelp = await runCmd([join(binDir, "opencode-teleport"), "--help"], { cwd: consumerDir });
    expect(aliasHelp.exitCode).toBe(0);
    expect(aliasHelp.stdout).toContain(`teleport (v${PKG_VERSION})`);
  });

  // admits: integration: executes every README.md CLI quickstart command verbatim from the packed tarball against linked git repos and HTTP OpenCode V2 protocol servers
  test("executes every README.md CLI quickstart command verbatim from the packed tarball", async () => {
    const readme = readFileSync(join(REPO_ROOT, "README.md"), "utf8");
    const commands = extractReadmeQuickstartCommands(readme);
    expect(commands.some((c) => c.startsWith("teleport --version"))).toBe(true);
    expect(commands.some((c) => c.startsWith("teleport --help"))).toBe(true);
    expect(commands.some((c) => c.startsWith("teleport status"))).toBe(true);
    expect(commands.some((c) => c.startsWith("teleport push"))).toBe(true);
    expect(commands.some((c) => c.startsWith("teleport attach"))).toBe(true);
    expect(commands.some((c) => c.startsWith("teleport pull"))).toBe(true);

    const pullIdx = commands.findIndex((c) => c.startsWith("teleport pull"));
    expect(pullIdx).toBeGreaterThan(0);
    const prePullScript = ['test "$(command -v teleport)" = "$EXPECTED_TELEPORT_BIN"', ...commands.slice(0, pullIdx)].join(
      "\n",
    );
    const pullScript = commands.slice(pullIdx).join("\n");

    const workDir = mkdtempSync(join(TMP_BASE, "tpt-cleanroom-http-"));
    extraDirs.push(workDir);
    const { local, remote } = await createLinkedGitPair(workDir);
    const sid = parseSessionId("ses_01cleanroomhttp000000000001");

    const localSrv = startHttpProtocolServer(
      new Map([
        [
          sid,
          {
            info: { id: sid, title: "Clean-room README round-trip" },
            messages: [
              { role: "user", text: "turn-1" },
              { role: "assistant", text: "turn-2" },
            ],
          },
        ],
      ]),
      "clean-local-pw",
    );
    const remoteSrv = startHttpProtocolServer(new Map(), "clean-remote-pw");
    httpServers.push(localSrv.server, remoteSrv.server);

    // Dirty local workspace: unpushed commit + staged edit + unstaged edit + untracked file
    await execGit(["checkout", "-b", "feat/clean-room-test"], { cwd: local });
    writeFileSync(join(local, "local-only.ts"), "export const localCommit = true;\n");
    await execGit(["add", "local-only.ts"], { cwd: local });
    await execGit(["commit", "-m", "unpushed local commit"], { cwd: local });
    writeFileSync(join(local, "app.ts"), "export const version = 2;\n");
    await execGit(["add", "app.ts"], { cwd: local });
    writeFileSync(join(local, "notes.txt"), "unstaged edit\n");
    writeFileSync(join(local, "scratch.md"), "untracked file\n");
    const prePushStatus = (await execGit(["status", "--porcelain=v1", "-uall"], { cwd: local })).stdout;

    const env: Record<string, string | undefined> = {
      ...process.env,
      PATH: `${binDir}:${process.env["PATH"] ?? ""}`,
      EXPECTED_TELEPORT_BIN: join(binDir, "teleport"),
      SESSION_ID: sid,
      LOCAL_SERVER: localSrv.url,
      OPENCODE_SERVER_PASSWORD: "clean-local-pw",
      REMOTE_SERVER: remoteSrv.url,
      TELEPORT_REMOTE_PASSWORD: "clean-remote-pw",
      REMOTE_DIR: remote,
      TELEPORT_TRANSPORT: "local",
    };

    const prePullRes = await runCmd(["bash", "-euo", "pipefail"], {
      cwd: local,
      env,
      stdinText: `${prePullScript}\n`,
    });
    expect(prePullRes.stderr).toBe("");
    expect(prePullRes.exitCode).toBe(0);
    expect(prePullRes.stdout).toContain(PKG_VERSION);
    expect(prePullRes.stdout).toContain(`Teleported session ${sid}`);
    expect(prePullRes.stdout).toContain(`opencode --server ${remoteSrv.url} --session ${sid} ${remote}`);

    // Verify remote matches local byte-for-byte after verbatim README push
    expect((await execGit(["status", "--porcelain=v1", "-uall"], { cwd: remote })).stdout).toBe(prePushStatus);
    expect(remoteSrv.sessions.get(sid)?.messages).toHaveLength(2);

    // Mutate remote repo + append remote turn
    writeFileSync(join(remote, "remote-only.ts"), "export const remoteCommit = true;\n");
    await execGit(["add", "remote-only.ts"], { cwd: remote });
    await execGit(["commit", "-m", "remote commit", "--", "remote-only.ts"], { cwd: remote });
    writeFileSync(join(remote, "notes.txt"), "edited remotely\n");
    rmSync(join(remote, "scratch.md"));
    writeFileSync(join(remote, "from-remote.md"), "created on remote\n");
    const remoteSession = remoteSrv.sessions.get(sid)!;
    remoteSrv.sessions.set(sid, {
      info: remoteSession.info,
      messages: [...remoteSession.messages, { role: "assistant", text: "remote-turn-3" }],
    });
    const prePullRemoteStatus = (await execGit(["status", "--porcelain=v1", "-uall"], { cwd: remote })).stdout;
    const prePullRemoteHead = (await inspectRepo(remote)).headSha;

    // Execute README pull command verbatim
    const pullRes = await runCmd(["bash", "-euo", "pipefail"], {
      cwd: local,
      env,
      stdinText: `${pullScript}\n`,
    });
    expect(pullRes.stderr).toBe("");
    expect(pullRes.exitCode).toBe(0);
    expect(pullRes.stdout).toContain(`Pulled session ${sid} back locally`);

    // Verify lossless round-trip locally
    const localAfter = await inspectRepo(local);
    expect(localAfter.headSha).toBe(prePullRemoteHead);
    expect((await execGit(["status", "--porcelain=v1", "-uall"], { cwd: local })).stdout).toBe(prePullRemoteStatus);
    expect(readFileSync(join(local, "notes.txt"), "utf8")).toBe("edited remotely\n");
    expect(readFileSync(join(local, "from-remote.md"), "utf8")).toBe("created on remote\n");
    expect(readSessionLease(localAfter.gitDir, sid)?.state).toBe("local_active");
    expect(localSrv.sessions.get(sid)?.messages).toHaveLength(3);
  }, 30_000);

  // admits: integration: executes verbatim README.md CLI quickstart commands from packed tarball against two live opencode serve instances
  liveOpencodeTest(
    "executes verbatim README.md CLI quickstart commands from packed tarball against two live opencode serve instances",
    async () => {
      const readme = readFileSync(join(REPO_ROOT, "README.md"), "utf8");
      const commands = extractReadmeQuickstartCommands(readme);
      const pullIdx = commands.findIndex((c) => c.startsWith("teleport pull"));
      const prePullScript = commands.slice(0, pullIdx).join("\n");
      const pullScript = commands.slice(pullIdx).join("\n");

      const workDir = mkdtempSync(join(TMP_BASE, "tpt-cleanroom-live-"));
      extraDirs.push(workDir);
      const { local, remote } = await createLinkedGitPair(workDir);

      const startLive = async (name: string, repo: string, password: string) => {
        const port = pickFreePort();
        const home = join(workDir, `oc-${name}`);
        for (const d of ["data", "config/opencode", "state", "cache"]) {
          mkdirSync(join(home, d), { recursive: true });
        }
        const proc = Bun.spawn(["opencode", "serve", "--hostname", "127.0.0.1", "--port", String(port)], {
          cwd: repo,
          env: {
            ...process.env,
            XDG_DATA_HOME: join(home, "data"),
            XDG_CONFIG_HOME: join(home, "config"),
            XDG_STATE_HOME: join(home, "state"),
            XDG_CACHE_HOME: join(home, "cache"),
            OPENCODE_DB: join(home, "data", "opencode.db"),
            OPENCODE_SERVER_PASSWORD: password,
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        liveProcs.push(proc);
        const url = `http://127.0.0.1:${port}`;
        const authHeader = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
        for (let i = 0; i < 60; i++) {
          try {
            const r = await fetch(`${url}/api/info`, { headers: { Authorization: authHeader } });
            if (r.ok) break;
          } catch {}
          await Bun.sleep(100);
        }
        return { url, password, authHeader, client: new OpenCodeServerClient({ url, password }) };
      };

      const srv1 = await startLive("local", local, "live-local-pw");
      const srv2 = await startLive("remote", remote, "live-remote-pw");

      const created = (await (
        await fetch(`${srv1.url}/api/session?directory=${encodeURIComponent(local)}`, {
          method: "POST",
          headers: { "content-type": "application/json", Authorization: srv1.authHeader },
          body: JSON.stringify({ title: "Clean-room live opencode" }),
        })
      ).json()) as { data: { id: string } };
      const sid: SessionId = parseSessionId(created.data.id);

      const turn1 = await fetch(`${srv1.url}/api/session/${sid}/shell?directory=${encodeURIComponent(local)}`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: srv1.authHeader },
        body: JSON.stringify({ command: "echo tarball-turn-1" }),
      });
      expect(turn1.status).toBe(204);
      await srv1.client.quiesce(sid, local);

      writeFileSync(join(local, "notes.txt"), "dirty via tarball\n");
      writeFileSync(join(local, "untracked.txt"), "clean-room untracked\n");

      const env: Record<string, string | undefined> = {
        ...process.env,
        PATH: `${binDir}:${process.env["PATH"] ?? ""}`,
        SESSION_ID: sid,
        LOCAL_SERVER: srv1.url,
        OPENCODE_SERVER_PASSWORD: srv1.password,
        REMOTE_SERVER: srv2.url,
        TELEPORT_REMOTE_PASSWORD: srv2.password,
        REMOTE_DIR: remote,
        TELEPORT_TRANSPORT: "local",
      };

      const prePullRes = await runCmd(["bash", "-euo", "pipefail"], {
        cwd: local,
        env,
        stdinText: `${prePullScript}\n`,
      });
      expect(prePullRes.stderr).toBe("");
      expect(prePullRes.exitCode).toBe(0);
      expect(readFileSync(join(remote, "untracked.txt"), "utf8")).toBe("clean-room untracked\n");

      const turn2 = await fetch(`${srv2.url}/api/session/${sid}/shell?directory=${encodeURIComponent(remote)}`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: srv2.authHeader },
        body: JSON.stringify({ command: "echo tarball-turn-2" }),
      });
      expect(turn2.status).toBe(204);
      await srv2.client.quiesce(sid, remote);
      writeFileSync(join(remote, "notes.txt"), "updated on live remote\n");

      const pullRes = await runCmd(["bash", "-euo", "pipefail"], {
        cwd: local,
        env,
        stdinText: `${pullScript}\n`,
      });
      expect(pullRes.stderr).toBe("");
      expect(pullRes.exitCode).toBe(0);
      expect(readFileSync(join(local, "notes.txt"), "utf8")).toBe("updated on live remote\n");

      const finalTranscript = await srv1.client.exportSession(sid, local);
      const outputs = finalTranscript.messages
        .filter((m) => m["type"] === "shell")
        .map((m) => String((m["output"] as { output?: string } | undefined)?.output ?? "").trim());
      expect(outputs).toEqual(["tarball-turn-1", "tarball-turn-2"]);
    },
    30_000,
  );
});
