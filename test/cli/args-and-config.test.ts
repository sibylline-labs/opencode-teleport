import { describe, expect, test } from "bun:test";
import { isTeleportError } from "../../src/core/index";
import { parseCliArgs, resolveLocalServerConfig, resolveRemoteTarget, runCli } from "../../src/cli/index";
import { parseSlashTeleportArgs } from "../../src/plugin/index";

describe("CLI argument parsing, alias normalization, and fail-closed config", () => {
  // admits: algorithmic: verifies push/cloud and pull/local alias mapping, flag validation, and slash command parsing
  test("parses CLI flags and normalizes cloud/local aliases in both CLI and /teleport plugin", () => {
    const pushArgs = parseCliArgs([
      "cloud",
      "--session",
      "ses_0123456789abcdef",
      "--remote",
      "http://127.0.0.1:4096",
      "--remote-dir",
      "/workspace/app",
      "--transport",
      "rpc",
      "--max-untracked-bytes",
      "4096",
      "--attach",
      "--force",
      "--json",
    ]);
    expect(pushArgs.command).toBe("push");
    expect(pushArgs.transport).toBe("rpc");
    expect(pushArgs.maxUntrackedBytes).toBe(4096);
    expect(pushArgs.attach).toBe(true);
    expect(pushArgs.force).toBe(true);
    expect(pushArgs.json).toBe(true);

    const pullArgs = parseCliArgs(["local", "-s", "ses_0123456789abcdef"]);
    expect(pullArgs.command).toBe("pull");

    const slashPush = parseSlashTeleportArgs("cloud --remote http://box:4096 --remote-dir /app --force");
    expect(slashPush.action).toBe("push");
    expect(slashPush.remoteUrl).toBe("http://box:4096");
    expect(slashPush.force).toBe(true);

    expect(parseSlashTeleportArgs("local").action).toBe("pull");
  });

  // admits: algorithmic: the first word is a subcommand or a host, so a wrong branch here sends a session to the wrong place
  test("/teleport reads an unknown first word or --to as a Rex host, and refuses two destinations", () => {
    expect(parseSlashTeleportArgs("DevBox --bg --clean")).toMatchObject({ action: "push", rexHost: "DevBox", background: true, clean: true });
    expect(parseSlashTeleportArgs('push --to "my mac" --remote-dir /app')).toMatchObject({ rexHost: "my mac", remoteDir: "/app" });
    expect(parseSlashTeleportArgs("offload --to devbox --all")).toMatchObject({ action: "offload", rexHost: "devbox", all: true });
    expect(parseSlashTeleportArgs("cloud").rexHost).toBeUndefined();
    for (const refused of ["--bg", "cloud --to devbox", "devbox --remote http://box:1", "pull --to devbox"]) {
      expect(() => parseSlashTeleportArgs(refused)).toThrow();
    }
  });

  // admits: algorithmic: ensures missing required server/remote config fails closed with exit code 2 and never synthesizes defaults
  test("fails closed on missing config and outputs dry-run attach command cleanly", async () => {
    const bareArgs = parseCliArgs(["push", "--session", "ses_0123456789abcdef"]);
    let cfgErr: unknown;
    try {
      resolveLocalServerConfig(bareArgs, process.cwd(), {});
    } catch (e) {
      cfgErr = e;
    }
    expect(isTeleportError(cfgErr) && cfgErr.code === "config_missing").toBe(true);

    let remoteErr: unknown;
    try {
      resolveRemoteTarget(bareArgs, process.cwd(), {}, true);
    } catch (e) {
      remoteErr = e;
    }
    expect(isTeleportError(remoteErr) && remoteErr.code === "config_missing").toBe(true);

    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(
      [
        "attach",
        "--session",
        "ses_0123456789abcdef",
        "--remote",
        "http://127.0.0.1:4096",
        "--remote-dir",
        "/workspace/repo",
        "--dry-run",
      ],
      { stdout: (l) => out.push(l), stderr: (l) => err.push(l), env: {} },
    );
    expect(code).toBe(0);
    expect(err).toEqual([]);
    expect(out[0]).toBe("opencode --server http://127.0.0.1:4096 --session ses_0123456789abcdef /workspace/repo");

    // Unknown command returns non-zero exit code 2
    const badCode = await runCli(["bogus"], { stdout: () => {}, stderr: (l) => err.push(l), env: {} });
    expect(badCode).toBe(2);
  });

  // admits: algorithmic: enforces --password > OPENCODE_SERVER_PASSWORD > OPENCODE_PASSWORD precedence for local config without leaking to remote
  test("resolves local password with --password > OPENCODE_SERVER_PASSWORD > OPENCODE_PASSWORD precedence", () => {
    const bare = parseCliArgs(["status"]);

    // 1. Falls back to OPENCODE_PASSWORD when OPENCODE_SERVER_PASSWORD is unset or empty
    expect(
      resolveLocalServerConfig(bare, process.cwd(), {
        OPENCODE_SERVER_URL: "http://127.0.0.1:4096",
        OPENCODE_PASSWORD: "v25-password",
      }),
    ).toEqual({ url: "http://127.0.0.1:4096", password: "v25-password" });

    expect(
      resolveLocalServerConfig(bare, process.cwd(), {
        OPENCODE_SERVER_URL: "http://127.0.0.1:4096",
        OPENCODE_SERVER_PASSWORD: "",
        OPENCODE_PASSWORD: "v25-password",
      }),
    ).toEqual({ url: "http://127.0.0.1:4096", password: "v25-password" });

    // 2. OPENCODE_SERVER_PASSWORD beats OPENCODE_PASSWORD
    expect(
      resolveLocalServerConfig(bare, process.cwd(), {
        OPENCODE_SERVER_URL: "http://127.0.0.1:4096",
        OPENCODE_SERVER_PASSWORD: "legacy-server-password",
        OPENCODE_PASSWORD: "v25-password",
      }),
    ).toEqual({ url: "http://127.0.0.1:4096", password: "legacy-server-password" });

    // 3. --password beats both env vars
    const withFlag = parseCliArgs(["push", "--password", "cli-flag-password"]);
    expect(
      resolveLocalServerConfig(withFlag, process.cwd(), {
        OPENCODE_SERVER_URL: "http://127.0.0.1:4096",
        OPENCODE_SERVER_PASSWORD: "legacy-server-password",
        OPENCODE_PASSWORD: "v25-password",
      }),
    ).toEqual({ url: "http://127.0.0.1:4096", password: "cli-flag-password" });

    // 4. OPENCODE_PASSWORD never leaks into remote target password
    const remote = resolveRemoteTarget(
      parseCliArgs(["push", "--remote", "https://remote.example:4096", "--remote-dir", "/repo"]),
      process.cwd(),
      { OPENCODE_PASSWORD: "v25-password" },
      true,
    );
    expect(remote.password).toBeUndefined();
  });

  // admits: algorithmic: a default host that outranks a flag, or a file setting that outranks --rex-host, sends the session to a machine the user did not name
  test("--rex-host beats configured transports, and TELEPORT_REX_HOST only fills in for a push that names no target", () => {
    const resolve = (argv: string[], env: Record<string, string>, required = true) =>
      resolveRemoteTarget(parseCliArgs(argv), process.cwd(), env, required);
    const dir = ["--remote-dir", "/repo"];
    const env = { TELEPORT_REX_HOST: "fallback" };

    expect(resolve(["push", "--rex-host", "devbox", ...dir], { TELEPORT_TRANSPORT: "cloud" })).toEqual({
      directory: "/repo",
      rexHost: "devbox",
      transport: "rex",
    });
    expect(resolve(["push", ...dir], env).rexHost).toBe("fallback");
    expect(resolve(["push", "--ssh", "me@box", "--remote", "http://box:1", ...dir], env).transport).toBe("ssh");
    expect(resolve(["pull"], env, false)).toEqual({});

    const refusal = (argv: string[]): unknown => {
      try {
        return resolve(argv, {});
      } catch (err) {
        return isTeleportError(err) ? err.code : err;
      }
    };
    expect(refusal(["push", "--rex-host", "devbox"])).toBe("config_missing");
    expect(refusal(["push", "--rex-host", "devbox", "--transport", "rpc", ...dir])).toBe("invalid_arguments");
  });

  // admits: algorithmic: verifies <subcommand> --help and help <subcommand> render subcommand-specific usage while preserving global teleport --help
  test("renders subcommand-specific help for <subcommand> --help while keeping global help intact", async () => {
    const runHelp = async (argv: readonly string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli(argv, { stdout: (l) => out.push(l), stderr: (l) => err.push(l), env: {} });
      return { code, stdout: out.join("\n"), stderr: err.join("\n") };
    };

    // Global help unchanged
    const global = await runHelp(["--help"]);
    expect(global.code).toBe(0);
    expect(global.stderr).toBe("");
    expect(global.stdout).toContain("COMMANDS");
    expect(global.stdout).toContain("login");
    expect(global.stdout).toContain("push");
    expect(global.stdout).toContain("pull [runId]");

    // Per-subcommand help shows subcommand-specific usage & relevant flags only
    const pushHelp = await runHelp(["push", "--help"]);
    expect(pushHelp.code).toBe(0);
    expect(pushHelp.stdout).toContain("teleport push");
    expect(pushHelp.stdout).toContain("--remote");
    expect(pushHelp.stdout).toContain("--transport");
    expect(pushHelp.stdout).not.toContain("--no-browser");
    expect(pushHelp.stdout).not.toContain("COMMANDS");

    const pullHelp = await runHelp(["pull", "-h"]);
    expect(pullHelp.code).toBe(0);
    expect(pullHelp.stdout).toContain("teleport pull");
    expect(pullHelp.stdout).toContain("--run");
    expect(pullHelp.stdout).not.toContain("--attach");

    const cloudHelp = await runHelp(["cloud", "--help"]);
    expect(cloudHelp.code).toBe(0);
    expect(cloudHelp.stdout).toContain("teleport cloud");
    expect(cloudHelp.stdout).toContain("--no-attach");
    expect(cloudHelp.stdout).not.toContain("--ssh");

    const localHelp = await runHelp(["local", "--help"]);
    expect(localHelp.code).toBe(0);
    expect(localHelp.stdout).toContain("teleport local");

    const loginHelp = await runHelp(["login", "--help"]);
    expect(loginHelp.code).toBe(0);
    expect(loginHelp.stdout).toContain("teleport login");
    expect(loginHelp.stdout).toContain("--no-browser");
    expect(loginHelp.stdout).toContain("--device");
    expect(loginHelp.stdout).not.toContain("--max-untracked-bytes");

    for (const sub of ["logout", "whoami", "attach", "status"] as const) {
      const res = await runHelp([sub, "--help"]);
      expect(res.code).toBe(0);
      expect(res.stdout).toContain(`teleport ${sub}`);
      expect(res.stdout).not.toContain("COMMANDS");
    }

    const topicHelp = await runHelp(["help", "push"]);
    expect(topicHelp.code).toBe(0);
    expect(topicHelp.stdout).toContain("teleport push");
    expect(topicHelp.stdout).not.toContain("COMMANDS");
  });
});
