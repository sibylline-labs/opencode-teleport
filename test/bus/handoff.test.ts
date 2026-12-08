import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createErisBus } from "../../src/bus/index";
import { parseRunId, parseSessionId, TeleportError, type TeleportBundleV1 } from "../../src/core/index";
import { teleportPull, teleportPush, type TeleportPushOptions } from "../../src/engine/index";
import { execGit } from "../../src/git/index";
import type { OpenCodeServerClient } from "../../src/opencode/index";
import type { TeleportTransport } from "../../src/transport/index";

const SESSION_ID = parseSessionId("ses_0123456789busmove");
const RUN_ID = parseRunId("01JDEMRN000000000000000077");
const SERVER = { url: "http://127.0.0.1:1" };
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A repo, a shared call log, and an `eris` on PATH that logs its verb, then runs `script`. */
async function setup(script: string | null) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tpt-bus-")));
  tempDirs.push(root);
  const repo = join(root, "repo");
  const log = join(root, "calls.log");
  await execGit(["init", "-b", "main", repo], { cwd: root });
  writeFileSync(join(repo, "app.ts"), "export const n = 1;\n");
  await execGit(["add", "."], { cwd: repo });
  await execGit(["-c", "user.email=dev@example.com", "-c", "user.name=Dev", "commit", "-m", "initial"], { cwd: repo });
  await execGit(["remote", "add", "origin", "https://github.com/acme/demo.git"], { cwd: repo });
  if (script !== null) {
    const bin = join(root, "eris");
    writeFileSync(bin, `#!/bin/sh\necho "eris $2 $4" >> "${log}"\ncd "${root}"\n${script}\n`);
    chmodSync(bin, 0o755);
  }
  const bus = createErisBus({ cwd: repo, env: { PATH: `${root}:/usr/bin:/bin` }, settleMs: 0, pollIntervalMs: 5, takenTimeoutMs: 2000 });
  const note = (line: string): void => writeFileSync(log, `${line}\n`, { flag: "a" });
  const calls = (): string[] => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
  const localClient = {
    quiesce: async () => (note("quiesce"), { interrupted: false }),
    exportSession: async () => (note("export"), { info: { id: SESSION_ID }, messages: [{ id: "m1" }] }),
    importSession: async () => note("import"),
  } as unknown as OpenCodeServerClient;
  let stored: TeleportBundleV1 | undefined;
  const transport = (fail: boolean): TeleportTransport =>
    ({
      kind: "cloud",
      pushBundle: async (bundle: TeleportBundleV1) => {
        note("push");
        if (fail) throw new TeleportError("cloud_run_failed", "no sandbox");
        stored = bundle;
        return { sessionId: SESSION_ID, runId: RUN_ID, remoteUrl: "https://cloud.test", remoteDirectory: "", headSha: bundle.repo.head_sha, leaseId: bundle.lease.lease_id, transport: "cloud", attachCommand: [] };
      },
      pullBundle: async () => (note("pull"), stored!),
    }) as unknown as TeleportTransport;
  const pushOptions = (fail = false): TeleportPushOptions => ({
    sessionId: SESSION_ID,
    localDir: repo,
    localServer: SERVER,
    remote: { url: "https://cloud.test", directory: "", transport: "cloud" },
    localClient,
    transport: transport(fail),
    bus,
  });
  const pull = () => teleportPull({ sessionId: SESSION_ID, localDir: repo, localServer: SERVER, localClient, transport: transport(false), bus });
  return { calls, pushOptions, pull };
}

/** An eris whose session is taken by the cloud on the second status read. */
const WORKING = `
state() { printf '{"session":"${SESSION_ID}","state":"%s"}\\n' "$1"; }
case "$2" in
  pause) state paused ;;
  resume) state local ;;
  status)
    if [ -f polled ]; then s=away; else s=paused; touch polled; fi
    printf '{"hub":"connected","handoffs":[{"session":"${SESSION_ID}","state":"%s"}]}\\n' "$s" ;;
esac`;

describe("event bus handoff around a cloud teleport", () => {
  // admits: boundary-io: the order of real eris processes against quiesce, export and import; a pause after the export loses an event to the abandoned copy, and a resume before the import steers the stale one
  test("pauses before the export, waits for the cloud to take over, resumes after the import", async () => {
    const t = await setup(WORKING);
    expect((await teleportPush(t.pushOptions())).bus).toBe("away");
    expect((await t.pull()).bus).toBe("local");
    expect(t.calls()).toEqual([
      `eris pause ${SESSION_ID}`,
      "quiesce",
      "export",
      "push",
      "eris status json",
      "eris status json",
      "pull",
      "import",
      `eris resume ${SESSION_ID}`,
    ]);
  });

  // admits: boundary-io: a failed push leaves the local session deaf unless the pause is undone
  test("resumes when the push fails", async () => {
    const t = await setup(WORKING);
    await expect(teleportPush(t.pushOptions(true))).rejects.toThrow("no sandbox");
    expect(t.calls().at(-1)).toBe(`eris resume ${SESSION_ID}`);
  });

  // admits: boundary-io: teleport must work unchanged for a user without eris, with an older one, or with a session on no bus, and an eris fault must be visible but harmless
  test.each([
    ["no eris", null, undefined],
    ["an eris without the commands", "echo 'slug: bus-usage' >&2; exit 2", undefined],
    ["a session on no bus", "echo 'slug: bus-channel-unbound' >&2; exit 3", undefined],
    ["a broken eris", "echo boom >&2; exit 1", "failed" as const],
  ])("completes the round trip with %s", async (_label, script, bus) => {
    const t = await setup(script);
    expect((await teleportPush(t.pushOptions())).bus).toBe(bus);
    expect((await t.pull()).bus).toBe(bus);
    expect(t.calls().filter((c) => !c.startsWith("eris"))).toEqual(["quiesce", "export", "push", "pull", "import"]);
  });
});
