// admits: integration: the stub `rex` in the transport tests repeats what we believe Rex does; only real Rex and `opencode serve` processes can prove it
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseSessionId, type SessionId } from "../../src/core/index";
import { execGit, inspectRepo, readSessionLease } from "../../src/git/index";
import { discoverLocalOpenCodeServer, OpenCodeServerClient } from "../../src/opencode/index";

const REPO_ROOT = resolve(import.meta.dir, "../..");
// Opt-in: it starts two Rex servers and two opencode servers, all on throwaway home directories.
const live = process.env["REQUIRE_REX_E2E"] === "1";
const liveTest = live ? test : test.skip;

interface Machine {
  readonly home: string;
  readonly repo: string;
  readonly env: Record<string, string>;
}

let root: string | undefined;
let near: Machine;
let far: Machine;
let sid: SessionId;
let client: OpenCodeServerClient;
const running: Bun.Subprocess[] = [];
/** What a shell inside a Rex pane has set. None of it may redirect a command that names its own host. */
const PANE = { REX_SERVER: "unix:///nowhere.sock", REX_SESSION: "session:none", REX_BLOCK: "block:none" };

function machine(base: string, name: string): Machine {
  const home = join(base, name);
  mkdirSync(join(home, "tmp"), { recursive: true });
  mkdirSync(join(home, ".config/opencode"), { recursive: true });
  writeFileSync(join(home, ".config/opencode/opencode.json"), JSON.stringify({ plugins: [REPO_ROOT] }));
  const env = { PATH: process.env["PATH"] ?? "", HOME: home, TMPDIR: join(home, "tmp"), SHELL: "/bin/sh" };
  return { home, repo: join(home, "repo"), env };
}

function serve(m: Machine, argv: readonly string[], cwd: string): void {
  running.push(Bun.spawn([...argv], { cwd, env: m.env, stdout: "ignore", stderr: "ignore" }));
}

async function run(m: Machine, argv: readonly string[]) {
  const proc = Bun.spawn([...argv], { cwd: m.home, env: { ...m.env, ...PANE }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

async function until(what: string, ok: () => Promise<boolean> | boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await ok()) return;
    await Bun.sleep(100);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

const teleport = (...args: string[]): string[] => [
  process.execPath,
  join(REPO_ROOT, "bin/teleport.ts"),
  ...args,
  "--dir",
  near.repo,
  "--json",
];
const pushTo = (host: string): string[] =>
  teleport("push", "--session", sid, "--rex-host", host, "--remote-dir", far.repo);
const farSessions = async (): Promise<string> => (await run(near, ["rex", "-S", "devbox", "ls", "--json"])).stdout;
const lease = async (): Promise<string | undefined> =>
  readSessionLease((await inspectRepo(near.repo)).gitDir, sid)?.state;

async function expectNothingLeftBehind(): Promise<void> {
  expect(JSON.parse(await farSessions())).toEqual({ sessions: [] });
  expect(readdirSync(join(near.home, "tmp")).filter((name) => name.startsWith("teleport-rex-"))).toEqual([]);
}

async function commit(repo: string, file: string, message: string): Promise<void> {
  writeFileSync(join(repo, file), `export const from = "${message}";\n`);
  await execGit(["add", file], { cwd: repo });
  await execGit(["-c", "user.email=dev@example.com", "-c", "user.name=Dev", "commit", "-m", message], { cwd: repo });
}

beforeAll(async () => {
  if (!live) return;
  // A Unix socket path is limited to about 100 bytes, which the usual temp directory can exceed.
  root = realpathSync(mkdtempSync("/tmp/tpt-"));
  near = machine(root, "near");
  far = machine(root, "far");
  const origin = join(root, "origin.git");
  await execGit(["init", "--bare", "-b", "main", origin], { cwd: root });
  await execGit(["clone", origin, near.repo], { cwd: root });
  await commit(near.repo, "app.ts", "initial commit");
  await execGit(["push", "-u", "origin", "main"], { cwd: near.repo });
  await execGit(["clone", origin, far.repo], { cwd: root });

  const farSocket = `unix://${join(root, "far.sock")}`;
  const opencode = ["opencode", "serve", "--service", "--hostname", "127.0.0.1", "--port", "0"];
  serve(near, ["rex", "serve"], near.home);
  serve(far, ["rex", "serve", "--listen", farSocket], far.home);
  serve(near, opencode, near.repo);
  serve(far, opencode, far.repo);
  await until("both opencode servers", () => [near, far].every((m) => discoverLocalOpenCodeServer(m.env) !== null));
  await until("the near Rex server", async () => (await run(near, ["rex", "--autostart=false", "hosts", "list"])).code === 0);
  expect((await run(near, ["rex", "hosts", "add", "devbox", farSocket])).code).toBe(0);
  expect((await run(near, ["rex", "hosts", "add", "gone", `unix://${join(root, "gone.sock")}`])).code).toBe(0);
  await until("the far Rex server", async () =>
    (await run(near, ["rex", "hosts", "check", "devbox", "--json"])).stdout.includes('"reachable"'),
  );

  const server = discoverLocalOpenCodeServer(near.env)!;
  client = new OpenCodeServerClient(server);
  const auth = Buffer.from(`opencode:${server.password}`).toString("base64");
  const created = await fetch(`${server.url}/api/session`, {
    method: "POST",
    headers: { "content-type": "application/json", Authorization: `Basic ${auth}` },
    body: JSON.stringify({ title: "over real rex", location: { directory: near.repo } }),
  });
  sid = parseSessionId(((await created.json()) as { data: { id: string } }).data.id);
}, 60_000);

afterAll(async () => {
  for (const proc of running) proc.kill();
  await Promise.all(running.map((proc) => proc.exited));
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
});

describe("teleport over real Rex and opencode servers", () => {
  // admits: integration: the real `hosts check` exits 0 for this host
  liveTest("refuses an unreachable host", async () => {
    const out = await run(near, pushTo("gone"));
    expect(out.code).toBe(8);
    expect(out.stderr).toContain("cannot be reached: unreachable_from_here");
    expect(await lease()).toBe("local_active");
  }, 30_000);

  // admits: integration: real `rex forward` and `rex kill` decide whether a tunnel or session survives Ctrl-C
  liveTest("Ctrl-C during a push exits 130 with the lease and the host as they were", async () => {
    const proc = Bun.spawn(pushTo("devbox"), {
      cwd: near.home,
      env: { ...near.env, ...PANE },
      detached: true,
      stdout: "ignore",
      stderr: "ignore",
    });
    await until("the push's Rex session", async () => (await farSessions()).includes("teleport-"));
    process.kill(-proc.pid, "SIGINT");
    expect(await proc.exited).toBe(130);
    expect(await lease()).toBe("local_active");
    await expectNothingLeftBehind();
  }, 30_000);

  // admits: integration: commits, dirty edits and the transcript have to survive the real tunnel both ways
  liveTest("push and a pull with no flags round-trip commits, dirty edits and the transcript", async () => {
    await commit(near.repo, "near.ts", "unpushed local commit");
    writeFileSync(join(near.repo, "app.ts"), "export const version = 2;\n");
    const pushed = await run(near, [...pushTo("devbox"), "--force"]);
    expect(pushed.stderr).toBe("");
    expect(readFileSync(join(far.repo, "app.ts"), "utf8")).toBe("export const version = 2;\n");
    expect((await inspectRepo(far.repo)).headSha).toBe((await inspectRepo(near.repo)).headSha);
    expect(await lease()).toBe("handed_off");
    await expectNothingLeftBehind();

    await commit(far.repo, "far.ts", "remote commit");
    writeFileSync(join(far.repo, "app.ts"), "export const version = 3;\n");
    const pulled = await run(near, teleport("pull", "--session", sid));
    expect(pulled.stderr).toBe("");
    expect(readFileSync(join(near.repo, "app.ts"), "utf8")).toBe("export const version = 3;\n");
    expect((await inspectRepo(near.repo)).headSha).toBe((await inspectRepo(far.repo)).headSha);
    expect((await client.exportSession(sid, near.repo)).info.id).toBe(sid);
    expect(await lease()).toBe("local_active");
    await expectNothingLeftBehind();
    expect(pushed.stdout + pulled.stdout).not.toContain(discoverLocalOpenCodeServer(far.env)!.password!);

    // The pulled files are still uncommitted over there, which must not stop the next push. A later edit must.
    expect((await run(near, pushTo("devbox"))).stderr).toBe("");
    expect((await run(near, teleport("pull", "--session", sid))).stderr).toBe("");
    writeFileSync(join(far.repo, "app.ts"), "export const later = true;\n");
    const refused = await run(near, pushTo("devbox"));
    expect(refused.code).toBe(5);
    expect(refused.stderr).toContain("uncommitted change(s) that a push would delete");
    expect(readFileSync(join(far.repo, "app.ts"), "utf8")).toBe("export const later = true;\n");
  }, 60_000);
});
