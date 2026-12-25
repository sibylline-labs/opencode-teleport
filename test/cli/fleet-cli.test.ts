import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../../src/cli/index";
import { parseSessionId, TELEPORT_BUNDLE_VERSION, type SessionId, type TeleportBundleV1 } from "../../src/core/index";
import { captureWorkspace, execGit, inspectRepo, materializeWorkspace, readSessionLease } from "../../src/git/index";

const LEAD = parseSessionId("ses_0123456789fleetlead");
const LOOP = parseSessionId("ses_0123456789fleetloop");
const RUNS: Readonly<Record<string, string>> = { [LEAD]: "01JDEMRN0000000000000000A1", [LOOP]: "01JDEMRN0000000000000000B2" };
const ORIGIN = "https://github.com/acme/fleet-demo.git";
const SECRET = `ghp_${"a1B2c3D4e5F6g7H8".repeat(2)}xyZ9`;
const SLOW = 60_000;
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  for (const undo of cleanups.splice(0).reverse()) await undo();
});

async function git(cwd: string, ...argv: string[]): Promise<void> {
  await execGit(["-c", "user.email=dev@example.com", "-c", "user.name=Dev", ...argv], { cwd });
}

function serve(fetch: (req: Request, url: URL) => Response | Promise<Response>): string {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => fetch(req, new URL(req.url)) });
  cleanups.push(() => server.stop(true));
  return `http://127.0.0.1:${server.port}`;
}

/**
 * A lead in a clone and a loop it launched in a linked worktree, both dirty and mid-turn, with real git, the
 * real CLI, an `eris` on PATH and HTTP stand-ins for OpenCode and the cloud. Every step lands in one log.
 */
async function setup(options: { readonly refuseLaunchOf?: SessionId; readonly breakExportOf?: SessionId } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tpt-fleet-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const at = (name: string) => join(root, name);
  const [origin, lead, loop] = [at("origin.git"), at("lead"), at("loop")];
  await git(root, "init", "--bare", "-b", "main", origin);
  await git(root, "clone", origin, lead);
  writeFileSync(join(lead, "app.ts"), "export const n = 1;\n");
  await git(lead, "add", ".");
  await git(lead, "commit", "-m", "initial");
  await git(lead, "push", "-u", "origin", "main");
  const sandboxes: Record<string, string> = { [LEAD]: at("cloud-lead"), [LOOP]: at("cloud-loop") };
  for (const dir of Object.values(sandboxes)) await git(root, "clone", origin, dir);
  await git(root, "clone", origin, at("other-machine"));
  for (const dir of [lead, at("other-machine")]) await git(dir, "remote", "set-url", "origin", ORIGIN);
  await git(lead, "worktree", "add", "-b", "feat/loop", loop);
  writeFileSync(join(lead, "app.ts"), "export const n = 2;\n");
  writeFileSync(join(loop, "loop.ts"), "export const loop = 1;\n");

  const logFile = at("steps.log");
  const note = (line: string) => appendFileSync(logFile, `${line}\n`);
  const steps = () => (existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n") : []);

  // A bus whose sessions are `paused`, `away` or `local`; the cloud below takes a paused one over.
  mkdirSync(at("bus"));
  const roster = [
    { session: LEAD, runtime: "opencode", caller_session: null },
    { session: LOOP, runtime: "opencode", caller_session: LEAD },
    { session: "7f0c2a52-other-runtime", runtime: "claude-code", caller_session: LEAD },
    { session: "ses_0123456789stranger", runtime: "opencode", caller_session: "ses_0123456789someoneelse" },
  ];
  writeFileSync(at("roster.json"), JSON.stringify({ sessions: roster }));
  writeFileSync(
    at("eris"),
    `#!/bin/sh
cd "${root}"
set_state() { echo "$2 $1" >> steps.log; echo "$3" > "bus/$1"; printf '{"session":"%s","state":"%s"}\\n' "$1" "$3"; }
case "$2" in
  roster) cat roster.json ;;
  pause) set_state "$4" pause paused ;;
  resume) set_state "$4" resume local ;;
  status)
    sep=""; printf '{"handoffs":['
    for f in bus/*; do [ -f "$f" ] && printf '%s{"session":"%s","state":"%s"}' "$sep" "\${f#bus/}" "$(cat "$f")" && sep=","; done
    printf ']}\\n' ;;
esac
`,
  );
  chmodSync(at("eris"), 0o755);

  const active = new Set<string>([LEAD, LOOP]);
  const sessions = new Map<string, { info: Record<string, unknown>; messages: Record<string, unknown>[] }>(
    [
      [LEAD, lead],
      [LOOP, loop],
    ].map(([id, directory]) => [id!, { info: { id, title: id === LEAD ? "Lead" : "Loop", location: { directory } }, messages: [{ id: "m1", role: "user", text: "go" }] }]),
  );
  const server = serve(async (req, url) => {
    if (url.pathname === "/api/session/active") return Response.json({ data: Object.fromEntries([...active].map((id) => [id, { type: "running" }])) });
    if (url.pathname === "/api/experimental/session/import") {
      const body = (await req.json()) as { info: { id: string }; messages: Record<string, unknown>[] };
      if (sessions.has(body.info.id)) return Response.json({}, { status: 409 });
      sessions.set(body.info.id, { info: body.info, messages: body.messages });
      note(`import ${body.info.id}`);
      return Response.json({ data: { id: body.info.id } });
    }
    const [, id = "", verb = ""] = /^\/api\/(?:experimental\/)?session\/([^/]+)\/?(\w*)$/.exec(url.pathname) ?? [];
    const session = sessions.get(id);
    if (session === undefined) return Response.json({ _tag: "SessionNotFoundError" }, { status: 404 });
    if (verb === "export") {
      note(`export ${id}`);
      return id === options.breakExportOf ? Response.json({}, { status: 500 }) : Response.json({ data: session });
    }
    if (verb === "interrupt") {
      note(`interrupt ${id}`);
      return Response.json({ interrupted: active.delete(id) });
    }
    if (verb === "prompt") {
      note(`continue ${id}`);
      active.add(id);
    }
    if (verb === "" && req.method === "GET") return Response.json({ data: session.info });
    if (verb === "" && req.method === "DELETE") sessions.delete(id);
    return Response.json({});
  });

  const exports: Record<string, TeleportBundleV1> = {};
  const cloud = serve(async (req, url) => {
    if (url.pathname.includes("/opencode/")) {
      note(`cloud-continue ${/session\/([^/]+)/.exec(url.pathname)?.[1]}`);
      return Response.json({});
    }
    if (url.pathname === "/v1/demeter/runs/teleport") {
      const bundle = (await req.json()) as TeleportBundleV1;
      const id = bundle.session.info.id;
      note(`launch ${id}`);
      if (id === options.refuseLaunchOf) return Response.json({ code: "entitlement_lapsed" }, { status: 402 });
      const cwd = sandboxes[id]!;
      await materializeWorkspace({ cwd, bundle });
      writeFileSync(join(cwd, "cloud.ts"), `export const by = "${id}";\n`);
      await git(cwd, "add", "cloud.ts");
      await git(cwd, "commit", "-m", "cloud commit", "--", "cloud.ts");
      const captured = await captureWorkspace({ cwd, baseSha: bundle.repo.base_sha });
      exports[RUNS[id]!] = {
        version: TELEPORT_BUNDLE_VERSION,
        repo: { ...captured.repo, remote_url: ORIGIN },
        git_bundle: captured.git_bundle,
        worktree_patch: captured.worktree_patch,
        untracked_archive: captured.untracked_archive,
        session: { info: bundle.session.info, messages: [...bundle.session.messages, { id: "m2", role: "assistant", text: "cloud turn" }] },
        lease: { ...bundle.lease, lease_id: `tpt_${RUNS[id]}` as TeleportBundleV1["lease"]["lease_id"] },
      };
      writeFileSync(at(`bus/${id}`), "away\n");
      return Response.json({ run_id: RUNS[id], session_id: id, status: "running", attach_url: `${url.origin}/v1/demeter/runs/${RUNS[id]}/opencode`, dat_token: "dat_attach", dat_expires_at: null });
    }
    const [, run = "", verb] = /runs\/(\w{26})\/?(\w*)$/.exec(url.pathname) ?? [];
    if (verb === "export") return Response.json({ run_id: run, status: "succeeded", bundle: exports[run] });
    return Response.json({ status: "running", spent_micro_usd: 1_250_000, budget_micro_usd: 5_000_000 });
  });

  const state = at("state");
  const env = { PATH: `${root}:${process.env["PATH"]}`, XDG_STATE_HOME: state, TELEPORT_CLOUD_URL: cloud, TELEPORT_CLOUD_TOKEN: "test-bearer" };
  const fleet = async (argv: string[], extra: Record<string, string> = {}) => {
    const out: string[] = [];
    const err: string[] = [];
    const isStatus = argv[0] === "status";
    const code = await runCli(["fleet", ...argv, ...(isStatus ? [] : ["--server", server])], {
      stdout: (l) => out.push(l),
      stderr: (l) => err.push(l),
      env: { ...env, ...extra },
      sleepFn: async () => {},
    });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  const manifests = () => {
    const dir = join(state, "opencode-teleport", "fleets");
    return existsSync(dir) ? readdirSync(dir).map((name) => join(dir, name)) : [];
  };
  const leaseOf = async (id: SessionId) => readSessionLease((await inspectRepo(id === LEAD ? lead : loop)).gitDir, id);
  return { at, lead, loop, cloud, sessions, active, steps, fleet, manifests, leaseOf };
}

const read = (...path: string[]) => readFileSync(join(...path), "utf8");

describe("teleport fleet", () => {
  // admits: integration: a lead and its loop make the whole trip through the CLI; no unit sees that every member is packed before any run starts, or that each worktree, transcript, lease and bus claim comes back to its own session
  test("lifts a lead and the loop it launched together, and brings both back", async () => {
    const t = await setup();
    const push = await t.fleet(["push", "--dir", t.lead]);
    expect([push.code, push.out]).toEqual([0, expect.stringContaining("Lifted 2 session(s)")]);
    expect(push.err).toContain("2 cloud run(s), up to $10.00 in total ($5.00 each)");
    expect(push.err).toContain("7f0c2a52-other-runtime stays: runs on claude-code");
    expect(push.err).not.toContain("stranger");
    expect(push.out).not.toContain("dat_attach");

    const pushed = t.steps();
    for (const id of [LEAD, LOOP]) {
      expect(pushed.indexOf(`pause ${id}`)).toBeLessThan(pushed.indexOf(`interrupt ${id}`));
      expect(await t.leaseOf(id)).toMatchObject({ state: "handed_off", remote: { runId: RUNS[id] } });
      expect(pushed).toContain(`cloud-continue ${id}`);
    }
    const firstLaunch = pushed.findIndex((s) => s.startsWith("launch"));
    expect(pushed.filter((s) => s.startsWith("export")).length).toBe(2);
    expect(pushed.findLastIndex((s) => s.startsWith("export"))).toBeLessThan(firstLaunch);

    const status = await t.fleet(["status"]);
    expect(status.out).toContain("2 of 2 session(s) in the cloud, $2.50 of $10.00 spent");
    expect(status.out).toContain(`${LEAD} (lead): cloud, run ${RUNS[LEAD]} running`);

    const pull = await t.fleet(["pull", "--dir", t.lead]);
    expect([pull.code, pull.out]).toEqual([0, expect.stringContaining("Pulled 2 session(s)")]);
    for (const [id, dir] of [[LEAD, t.lead], [LOOP, t.loop]] as const) {
      expect(read(dir, "cloud.ts")).toContain(id);
      expect(t.sessions.get(id)?.messages.map((m) => m["id"])).toEqual(["m1", "m2"]);
      expect((await t.leaseOf(id))?.state).toBe("local_active");
      expect(t.steps().indexOf(`import ${id}`)).toBeLessThan(t.steps().indexOf(`resume ${id}`));
    }
    expect(read(t.lead, "app.ts")).toContain("n = 2");
    expect(read(t.loop, "loop.ts")).toContain("loop = 1");
    expect((await inspectRepo(t.loop)).branch).toBe("feat/loop");
    expect(t.manifests()).toEqual([]);
  }, SLOW);

  // admits: integration: one member's secret must leave every other member's lease, bus claim and running turn untouched; only the absence of any step across all of them shows it
  test("moves nothing and interrupts nobody when one member fails the scan", async () => {
    const t = await setup();
    writeFileSync(join(t.loop, "notes.txt"), `${SECRET}\n`);
    const push = await t.fleet(["push", "--dir", t.lead]);
    expect(push.code).toBe(4);
    expect(push.err).toContain("Nothing was lifted: 1 of 2 session(s)");
    expect(push.err).toContain(`x ${LOOP} [secret_detected]`);
    expect(push.err).not.toContain(SECRET);
    expect(t.steps()).toEqual([]);
    expect([await t.leaseOf(LEAD), await t.leaseOf(LOOP)]).toEqual([undefined, undefined]);
    expect(t.manifests()).toEqual([]);

    const rest = await t.fleet(["push", "--dir", t.lead, "--exclude", LOOP, "--dry-run"]);
    expect([rest.code, rest.out]).toEqual([0, expect.stringContaining("1 cloud run(s), up to $5.00")]);
  }, SLOW);

  // admits: integration: a member that breaks after the scan, when all are quiesced, must stop the others before their upload and give each session back; the ordering spans processes, so no type holds it
  test("gives every session back when one breaks while the fleet is being packed", async () => {
    const t = await setup({ breakExportOf: LOOP });
    const push = await t.fleet(["push", "--dir", t.lead]);
    expect(push.code).toBe(7);
    expect(push.err).toContain(`x ${LOOP} [opencode_server_error]`);
    expect(push.err).not.toContain(`x ${LEAD}`);
    expect(t.steps().filter((s) => s.startsWith("launch"))).toEqual([]);
    for (const id of [LEAD, LOOP]) {
      expect((await t.leaseOf(id))?.state).toBe("local_active");
      expect(t.steps()).toContain(`resume ${id}`);
      expect(t.active.has(id)).toBe(true);
    }
    expect(t.manifests()).toEqual([]);
  }, SLOW);

  // admits: integration: a refused launch after the others are up leaves a mixed fleet; the exit code, the leases and the manifest must agree on who is where, or a later pull skips or doubles a session
  test("keeps the lifted members and reports the one the cloud refused", async () => {
    const t = await setup({ refuseLaunchOf: LOOP });
    const push = await t.fleet(["push", "--dir", t.lead, "--json"]);
    expect(push.code).toBe(1);
    expect(JSON.parse(push.out)).toMatchObject({ lifted: [{ sessionId: LEAD }], failed: [{ sessionId: LOOP, code: "entitlement_required" }] });
    expect([(await t.leaseOf(LEAD))?.state, (await t.leaseOf(LOOP))?.state]).toEqual(["handed_off", "local_active"]);
    expect(t.active.has(LOOP)).toBe(true);
    expect(JSON.parse(read(t.manifests()[0]!)).members.map((m: { session_id: string }) => m.session_id)).toEqual([LEAD]);
  }, SLOW);

  // admits: boundary-io: two sessions in one git checkout, or a lift that interrupts the shell it runs in, are only visible on disk and in the environment
  test("refuses a shared checkout and a lift from inside the fleet", async () => {
    const t = await setup();
    const shared = await t.fleet(["push", "--dir", t.lead, "--worktree", `${LOOP}=${t.lead}`]);
    expect([shared.code, shared.err]).toEqual([2, expect.stringContaining("share the checkout")]);
    const inside = await t.fleet(["push", "--dir", t.lead], { OPENCODE_SESSION_ID: LOOP });
    expect([inside.code, inside.err]).toEqual([2, expect.stringContaining(`runs inside ${LOOP}`)]);
    expect(t.steps()).toEqual([]);
  }, SLOW);

  // admits: integration: with neither the worktrees nor the leases of the first machine, the copied manifest and a clone must be enough; git decides where a branch can be checked out
  test("restores a fleet on another machine from its manifest", async () => {
    const t = await setup();
    expect((await t.fleet(["push", "--dir", t.lead])).code).toBe(0);
    const manifest = t.at("copied.json");
    writeFileSync(manifest, read(t.manifests()[0]!));
    renameSync(t.lead, t.at("gone-lead"));
    renameSync(t.loop, t.at("gone-loop"));
    t.sessions.clear();
    const clone = t.at("other-machine");
    const elsewhere = { XDG_STATE_HOME: t.at("other-state") };

    const untrusted = await t.fleet(["pull", "--manifest", manifest, "--dir", clone], { ...elsewhere, TELEPORT_CLOUD_URL: "https://cloud.example.com" });
    expect([untrusted.code, untrusted.err]).toEqual([8, expect.stringContaining("auth_origin_mismatch")]);

    const pull = await t.fleet(["pull", "--manifest", manifest, "--dir", clone], elsewhere);
    expect([pull.code, pull.err]).toEqual([0, ""]);
    expect(read(clone, "cloud.ts")).toContain(LEAD);
    expect(read(clone, "app.ts")).toContain("n = 2");
    const landed = join(t.at("other-machine-fleet"), LOOP);
    expect(read(landed, "loop.ts")).toContain("loop = 1");
    expect((await inspectRepo(landed)).branch).toBe("feat/loop");
    expect([...t.sessions.keys()].sort()).toEqual([LEAD, LOOP].sort());
  }, SLOW);
});
