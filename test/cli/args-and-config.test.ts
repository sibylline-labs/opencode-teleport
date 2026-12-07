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
});
