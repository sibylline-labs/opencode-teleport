// admits: integration: runs the TUI plugin against the real server plugin handlers, a stub `rex` and a fake remote opencode, because the picker, the RPC fields and the transport only fail together
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import type { Plugin } from "@opencode/plugin/tui";
import { parseSessionId, type SessionExportPayload } from "../../src/core/index";
import { inspectRepo, readSessionLease } from "../../src/git/index";
import { createTeleportTuiPlugin } from "../../src/plugin/tui";
import { formatActiveProgressLine, type HandedOffBadgeState } from "../../src/plugin/tui-slot";
import { makeClonePair } from "../fixtures/clone-pair";
import { startFakeOpencode, type FakeOpencode } from "../fixtures/fake-opencode";

const STUB_BIN = resolve(import.meta.dir, "../fixtures/rex-stub");
const BASE_PATH = [dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter);
const SID = parseSessionId("ses_0123456789abcdef");
const OTHER = parseSessionId("ses_1111111111111111");
const THIRD = parseSessionId("ses_2222222222222222");

interface Option {
  readonly title: string;
  readonly value: string;
  readonly description?: string;
}

let root: string;
let local: string;
let remote: string;
let here: FakeOpencode;
let there: FakeOpencode;
let savedEnv: NodeJS.ProcessEnv;

beforeEach(async () => {
  savedEnv = { ...process.env };
  root = mkdtempSync(join(realpathSync(tmpdir()), "tpt-pick-"));
  ({ local, remote } = await makeClonePair(root));
  mkdirSync(join(root, "stub"));
  there = await startFakeOpencode({ directory: remote, password: "remote" });
  here = await startFakeOpencode({
    directory: local,
    password: "local",
    active: [SID, OTHER, THIRD],
    onEvent: (name, data) => emit(name, data),
  });
  for (const id of [SID, OTHER, THIRD]) here.sessions.set(id, { info: { id, title: id }, messages: [] } as SessionExportPayload);
  writeFileSync(join(root, "stub/service.json"), JSON.stringify({ url: there.url, password: "remote" }));
  scenario({});
  for (const name of Object.keys(process.env)) if (/^(REX|TELEPORT|OPENCODE)_/.test(name)) delete process.env[name];
  Object.assign(process.env, {
    PATH: `${STUB_BIN}${delimiter}${BASE_PATH}`,
    REX_STUB_DIR: join(root, "stub"),
    OPENCODE_SERVER_URL: here.url,
    OPENCODE_SERVER_PASSWORD: here.password,
  });
});

afterEach(async () => {
  for (const name of Object.keys(process.env)) if (!(name in savedEnv)) delete process.env[name];
  Object.assign(process.env, savedEnv);
  await Promise.all([here.stop(), there.stop()]);
  rmSync(root, { recursive: true, force: true });
});

function scenario(overrides: Record<string, unknown>): void {
  const base = { label: "devbox", check: { status: "reachable" }, forward: "relays" };
  writeFileSync(join(root, "stub/scenario.json"), JSON.stringify({ ...base, ...overrides }));
}

let emit: (name: string, data: unknown) => void = () => {};

/** The TUI plugin on a fake screen. `pick` chooses from each menu and `typed` answers each prompt. */
async function openTui(answers: { readonly pick?: (options: readonly Option[]) => string | undefined; readonly typed?: string }) {
  const toasts: { title?: string; message: string; variant?: string }[] = [];
  const menus: (readonly Option[])[] = [];
  const prompts: { title: string; value?: string }[] = [];
  const banners = new Set<string>();
  const listeners = new Map<string, (event: { data: unknown }) => void>();
  let state: HandedOffBadgeState | undefined;
  let run: (input: string) => Promise<void> = async () => {};
  const call = (method: string) => async (input: unknown) => {
    const res = await fetch(`${here.url}/api/rpc/opencode-teleport/${method}?${new URLSearchParams({ "location[directory]": local })}`, {
      method: "POST",
      headers: { authorization: `Basic ${Buffer.from(`opencode:${here.password}`).toString("base64")}` },
      body: JSON.stringify({ input }),
    });
    const body = (await res.json()) as { output?: unknown };
    if (!res.ok) throw body;
    return body.output;
  };
  const note = (): void => {
    if (state?.active != null) banners.add(formatActiveProgressLine(state.active).replace(/^\S+ | \(\d+s\)/g, ""));
  };
  emit = (name, data) => {
    listeners.get(name)?.({ data });
    note();
  };
  const storage = (_key: string, { initial }: { initial: object }) => {
    if ("active" in initial) state = initial as HandedOffBadgeState;
    return [initial, (change: (draft: object) => void) => { change(initial); note(); return Promise.resolve(); }];
  };
  const cleanup = await createTeleportTuiPlugin().setup({
    location: { directory: local },
    storage: { memory: storage, store: storage },
    data: {
      location: { default: () => ({ directory: local }) },
      session: { get: () => undefined, sync: async () => {}, message: { sync: async () => {} } },
    },
    client: {
      rpc: () => ({
        events: { on: (name: string, fn: (event: { data: unknown }) => void) => (listeners.set(name, fn), () => {}) },
        ...Object.fromEntries(["sessions", "rex_hosts", "push", "pull", "offload"].map((m) => [m, call(m)])),
      }),
    },
    keymap: {
      layer: (factory: () => { commands: { slash?: unknown; run: (input: string) => Promise<void> }[] }) => {
        run = factory().commands.find((c) => c.slash !== undefined)!.run;
      },
    },
    ui: {
      router: { current: () => ({ type: "session", sessionID: SID }), navigate: () => {} },
      tabs: { enabled: () => false, list: () => [] },
      toast: { show: (t: (typeof toasts)[number]) => toasts.push(t) },
      slot: () => () => {},
      dialog: {
        select: async ({ options }: { options: readonly Option[] }) => (menus.push(options), answers.pick?.(options)),
        prompt: async (p: { title: string; value?: string }) => (prompts.push(p), answers.typed),
        confirm: async () => false,
      },
    },
  } as unknown as Plugin.Context);
  return { teleport: (input: string) => run(input), toasts, menus, prompts, banners, state: () => state!, cleanup };
}

const lease = async () => readSessionLease((await inspectRepo(local)).gitDir, SID);
const choose = (title: string) => (options: readonly Option[]) => options.find((o) => o.title === title)?.value;

describe("/teleport with Rex hosts", () => {
  // admits: integration: the whole loop a user sees, where a field dropped between the menu, the RPC and the lease would send the session elsewhere or nowhere
  test("the picker offers a reachable host, asks once for its directory, and pull comes back past other defaults", async () => {
    const tui = await openTui({ pick: choose("Push this session to devbox"), typed: remote });
    writeFileSync(join(local, "app.ts"), "export const version = 2;\n");

    await tui.teleport("");
    const [menu] = tui.menus;
    expect(menu!.map((o) => o.title)).toContain("Push this session to Cloud");
    expect(menu!.find((o) => o.title.endsWith("devbox"))!.description).toBe("Rex host · http://box");
    expect(menu!.some((o) => o.title.includes("asleep"))).toBe(false);
    expect(tui.prompts).toEqual([expect.objectContaining({ title: "Where is this repository on devbox?", value: local })]);
    expect(readFileSync(join(remote, "app.ts"), "utf8")).toBe("export const version = 2;\n");
    expect(there.prompts).toHaveLength(1);
    expect((await lease())?.remote).toMatchObject({ transport: "rex", rexHost: "devbox", directory: remote });
    expect(tui.state().sessions[SID]?.label).toBe("devbox");
    expect([...tui.banners].every((b) => b.startsWith("Teleporting to devbox"))).toBe(true);

    process.env["TELEPORT_REMOTE_URL"] = "http://127.0.0.1:9";
    process.env["TELEPORT_REMOTE_DIR"] = "/elsewhere";
    writeFileSync(join(remote, "app.ts"), "export const version = 3;\n");
    await tui.teleport("pull");
    expect(readFileSync(join(local, "app.ts"), "utf8")).toBe("export const version = 3;\n");
    expect((await lease())?.state).toBe("local_active");

    await tui.teleport("DevBox --bg --pause");
    expect((await lease())?.remote?.rexHost).toBe("devbox");
    expect(tui.prompts).toHaveLength(1);
    expect(there.prompts).toHaveLength(1);
    await (tui.cleanup as () => void)();
  }, 30_000);

  // admits: boundary-io: rex runs on the way to every /teleport menu, so its absence, silence or garbage must cost the user nothing but the extra entries
  test.each([
    ["is missing", () => { process.env["PATH"] = BASE_PATH; }, "rex is not on PATH"],
    ["never answers", () => scenario({ list: "hangs" }), "did not answer in time"],
    ["prints something else", () => scenario({ list: "junk" }), "printed no hosts array"],
  ])("still offers the cloud when rex %s, and says why when a host is named", async (_name, arrange, reason) => {
    arrange();
    const tui = await openTui({});
    const startedAt = Date.now();
    await tui.teleport("");
    expect(Date.now() - startedAt).toBeLessThan(4_000);
    const titles = tui.menus[0]!.map((o) => o.title);
    expect(titles).toContain("Push this session to Cloud");
    expect(titles.some((t) => t.includes("devbox"))).toBe(false);

    await tui.teleport("devbox");
    expect(tui.toasts.at(-1)!.message).toContain(reason);
    expect(tui.prompts).toEqual([]);
    expect(await lease()).toBeUndefined();
  }, 30_000);

  // admits: integration: any unknown first word now means a host, so a typo must stop at the host list instead of asking for a directory
  test("a mistyped subcommand names the known hosts and sends nothing", async () => {
    const tui = await openTui({ typed: remote });
    await tui.teleport("pul");
    expect(tui.toasts.at(-1)!.message).toContain("'pul' is not a /teleport command or a Rex host. Your Rex hosts: devbox, asleep.");
    expect(tui.prompts).toEqual([]);
    expect(there.requests).toEqual([]);
  }, 30_000);

  // admits: integration: each session's own "completed" event used to end the banner while the rest of the batch was still moving
  test("offload from the menu goes to the chosen host with one banner for the whole batch", async () => {
    const tui = await openTui({
      typed: remote,
      pick: (options) =>
        ["Offload active local sessions (2 running)", "devbox", "● ses_0123456789abcdef (this tab)"]
          .map((title) => choose(title)(options))
          .find((value) => value !== undefined),
    });
    await tui.teleport("");
    expect(there.sessions.has(SID)).toBe(true);

    await tui.teleport("pull");
    tui.banners.clear();
    await tui.teleport("offload --to devbox --all");
    expect([...there.sessions.keys()].sort()).toEqual([SID, OTHER, THIRD].sort());
    const banners = [...tui.banners];
    expect(banners.length).toBeGreaterThan(3);
    expect(banners.every((b) => b.startsWith("Offloading to devbox"))).toBe(true);
    expect(banners.at(-1)).toContain("2/2 · Teleport complete.");
    expect(tui.state().active).toBeNull();
    expect(tui.toasts.at(-1)!.message).toBe("2 offloaded to devbox");
  }, 30_000);
});
