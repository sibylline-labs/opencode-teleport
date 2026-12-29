// admits: integration: drives the real `teleport` CLI as a child process against a stub `rex` on PATH, so the argv, JSON shapes, exit codes and signals between them are exercised rather than injected
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { execGit, inspectRepo, readSessionLease } from "../../src/git/index";
import { parseSessionId, type SessionExportPayload } from "../../src/core/index";
import { startFakeOpencode, type FakeOpencode } from "../fixtures/fake-opencode";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const STUB_BIN = join(REPO_ROOT, "test/fixtures/rex-stub");
const SID = parseSessionId("ses_0123456789abcdef");
const REMOTE_PASSWORD = "remote-service-password";

let root: string;
let stub: string;
let local: string;
let remote: string;
let servers: FakeOpencode[];

beforeEach(async () => {
  root = mkdtempSync(join(realpathSync(tmpdir()), "tpt-rex-"));
  stub = join(root, "stub");
  local = join(root, "local");
  remote = join(root, "remote");
  servers = [];
  for (const dir of [stub, join(root, "home"), join(root, "tmp")]) mkdirSync(dir);
  const origin = join(root, "origin.git");
  await execGit(["init", "--bare", "-b", "main", origin], { cwd: root });
  await execGit(["clone", origin, local], { cwd: root });
  writeFileSync(join(local, "app.ts"), "export const version = 1;\n");
  const identity = ["-c", "user.email=dev@example.com", "-c", "user.name=Dev"];
  await execGit(["add", "."], { cwd: local });
  await execGit([...identity, "commit", "-m", "initial commit"], { cwd: local });
  await execGit(["push", "-u", "origin", "main"], { cwd: local });
  await execGit(["clone", origin, remote], { cwd: root });
});

afterEach(async () => {
  await Promise.all(servers.map((s) => s.stop()));
  rmSync(root, { recursive: true, force: true });
});

interface Scenario {
  readonly check?: { readonly status: string; readonly detail?: string };
  readonly forward?: "relays" | "exits";
  readonly active?: boolean;
  readonly beforeRemote?: (path: string) => Promise<void>;
}

async function start(scenario: Scenario = {}): Promise<{ readonly here: FakeOpencode; readonly there: FakeOpencode }> {
  const here = await startFakeOpencode({
    directory: local,
    password: "local-password",
    ...(scenario.active === true ? { active: [SID] } : {}),
  });
  const there = await startFakeOpencode({
    directory: remote,
    password: REMOTE_PASSWORD,
    ...(scenario.beforeRemote !== undefined ? { before: scenario.beforeRemote } : {}),
  });
  servers.push(here, there);
  here.sessions.set(SID, { info: { id: SID, title: "over rex" }, messages: [] } as SessionExportPayload);
  const { check = { status: "reachable" }, forward = "relays" } = scenario;
  writeFileSync(join(stub, "scenario.json"), JSON.stringify({ label: "devbox", check, forward }));
  writeFileSync(join(stub, "service.json"), JSON.stringify({ url: there.url, password: REMOTE_PASSWORD, pid: 1 }));
  return { here, there };
}

function spawnTeleport(here: FakeOpencode, args: readonly string[], env: Record<string, string> = {}, detached = false) {
  return Bun.spawn([process.execPath, join(REPO_ROOT, "bin/teleport.ts"), ...args, "--dir", local, "--json"], {
    cwd: local,
    detached,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: `${STUB_BIN}${delimiter}${process.env["PATH"] ?? ""}`,
      HOME: join(root, "home"),
      TMPDIR: join(root, "tmp"),
      REX_STUB_DIR: stub,
      OPENCODE_SERVER_URL: here.url,
      OPENCODE_SERVER_PASSWORD: here.password,
      ...env,
    },
  });
}

async function finish(proc: ReturnType<typeof spawnTeleport>) {
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

const PUSH = ["push", "--session", SID, "--rex-host", "devbox"];
const pushArgs = (): string[] => [...PUSH, "--remote-dir", remote];

const calls = (): string[][] =>
  readFileSync(join(stub, "calls.log"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);

async function leaseState(): Promise<string | undefined> {
  return readSessionLease((await inspectRepo(local)).gitDir, SID)?.state;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Nothing outlives a command: no tunnel process, no Rex session, no copy of the service file. */
function expectNothingLeftBehind(): void {
  const pidFile = join(stub, "forward.pid");
  if (existsSync(pidFile)) expect(isAlive(Number(readFileSync(pidFile, "utf8")))).toBe(false);
  const sessions = join(stub, "sessions");
  expect(existsSync(sessions) ? readdirSync(sessions) : []).toEqual([]);
  expect(readdirSync(join(root, "tmp")).filter((name) => name.startsWith("teleport-rex-"))).toEqual([]);
}

describe("teleport over a Rex host", () => {
  // admits: integration: a flag dropped between the CLI and the transport, or a changed rex JSON shape, only shows when the whole chain runs
  test("push, attach and a pull with no flags work from the lease and leave nothing behind", async () => {
    const { here, there } = await start({ active: true });
    writeFileSync(join(local, "app.ts"), "export const version = 2;\n");

    const pushed = await finish(spawnTeleport(here, pushArgs()));
    expect(pushed.stderr).toBe("");
    expect(pushed.code).toBe(0);
    expect(readFileSync(join(remote, "app.ts"), "utf8")).toBe("export const version = 2;\n");
    expect(there.sessions.has(SID)).toBe(true);
    expect(there.prompts).toHaveLength(1);
    const result = JSON.parse(pushed.stdout) as Record<string, unknown>;
    expect(result["remoteUrl"]).toBe("rex://devbox");
    expect(result["attachCommand"]).toEqual(["teleport", "attach", "--session", SID]);
    expect(await leaseState()).toBe("handed_off");
    expectNothingLeftBehind();

    const attached = await finish(spawnTeleport(here, ["attach", "--session", SID]));
    const seen = JSON.parse(attached.stdout) as { args: string[]; status: number };
    expect(seen.status).toBe(200);
    expect(seen.args).toEqual(["--server", expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/), "--session", SID, remote]);
    expectNothingLeftBehind();

    writeFileSync(join(remote, "app.ts"), "export const version = 3;\n");
    // A default host for pushes must not redirect a pull away from the host in the lease.
    const pulled = await finish(spawnTeleport(here, ["pull", "--session", SID], { TELEPORT_REX_HOST: "elsewhere" }));
    expect(pulled.stderr).toBe("");
    expect(pulled.code).toBe(0);
    expect(readFileSync(join(local, "app.ts"), "utf8")).toBe("export const version = 3;\n");
    expect(await leaseState()).toBe("local_active");
    expectNothingLeftBehind();

    expect(JSON.stringify(calls()) + pushed.stdout + pulled.stdout).not.toContain(REMOTE_PASSWORD);
  }, 30_000);

  // admits: boundary-io: `rex hosts check` exits 0 for a dead or swapped host, so trusting the exit code sends the session anyway
  test.each([
    ["an unreachable host", { status: "unreachable_from_here", detail: "no route to host" }, "no route to host"],
    ["a machine that is down", { status: "down" }, "down"],
    ["a different machine", { status: "reachable", detail: "answers as another machine" }, "may not be the machine you added"],
  ])("refuses %s before anything is sent", async (_name, check, message) => {
    const { here, there } = await start({ check });
    const { code, stderr } = await finish(spawnTeleport(here, pushArgs()));
    expect(code).toBe(8);
    expect(stderr).toContain(message);
    expect(calls().map((c) => c.slice(0, 2))).toEqual([["hosts", "list"], ["hosts", "check"]]);
    expect(there.requests).toEqual([]);
    expect(await leaseState()).toBe("local_active");
  }, 30_000);

  // admits: boundary-io: `rex -S` dials a value it does not know as an address, so an unlisted one must stop at the list
  test("refuses an address or unknown label and names the known hosts", async () => {
    const { here } = await start();
    const args = ["push", "--session", SID, "--rex-host", "127.0.0.1:7000", "--remote-dir", remote];
    const { code, stderr } = await finish(spawnTeleport(here, args));
    expect(code).toBe(2);
    expect(stderr).toContain("known: devbox");
    expect(calls()).toEqual([["hosts", "list", "--json"]]);
  }, 30_000);

  // admits: boundary-io: a tunnel that dies must report rex's stderr at once, not a timeout that hides it
  test("reports rex's own error as soon as the tunnel exits", async () => {
    const { here, there } = await start({ forward: "exits" });
    const startedAt = Date.now();
    const { code, stderr } = await finish(spawnTeleport(here, pushArgs()));
    expect(code).toBe(8);
    expect(stderr).toContain("bind: address already in use");
    expect(Date.now() - startedAt).toBeLessThan(10_000);
    expect(there.requests).toEqual([]);
    expect(await leaseState()).toBe("local_active");
    expectNothingLeftBehind();
  }, 30_000);

  // admits: integration: only a real process shows the exit status, the orphaned child and the stranded lease a signal can leave; the group case is what a terminal's Ctrl-C sends
  test.each([
    ["SIGINT to its process group", "SIGINT", 130, true],
    ["SIGTERM to the process", "SIGTERM", 143, false],
  ] as const)("%s mid-push closes the tunnel, restores the lease and exits with the signal's status", async (_name, signal, status, group) => {
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { here } = await start({
      beforeRemote: async (path) => {
        if (!path.endsWith("/receive")) return;
        reached.resolve();
        await release.promise;
      },
    });
    const proc = spawnTeleport(here, pushArgs(), {}, true);
    await Promise.race([reached.promise, proc.exited]);
    expect(proc.exitCode).toBeNull();
    expect(isAlive(Number(readFileSync(join(stub, "forward.pid"), "utf8")))).toBe(true);
    expect(await leaseState()).toBe("handing_off");

    process.kill(group ? -proc.pid : proc.pid, signal);
    const { code, stderr } = await finish(proc);
    release.resolve();
    expect(code).toBe(status);
    expect(stderr).toContain(signal === "SIGINT" ? "interrupted" : "terminated");
    expect(await leaseState()).toBe("local_active");
    expectNothingLeftBehind();
  }, 30_000);
});
