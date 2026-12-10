import { parseSessionExportPayload, TeleportError, type SessionExportPayload, type SessionId } from "../core/index";
import { normalizeServerUrl, type OpenCodeServerConfig } from "./auth";

export interface AttachCommandOptions {
  readonly serverUrl: string;
  readonly sessionId: SessionId;
  readonly directory?: string;
  readonly password?: string;
}

export function buildAttachCommand(options: AttachCommandOptions): string[] {
  const url = normalizeServerUrl(options.serverUrl);
  const args = ["opencode", "--server", url, "--session", options.sessionId];
  if (options.directory !== undefined && options.directory.length > 0) {
    args.push(options.directory);
  }
  return args;
}

export async function runAttach(options: AttachCommandOptions): Promise<number> {
  const cmd = buildAttachCommand(options);
  const env: Record<string, string | undefined> = { ...process.env };
  if (options.password !== undefined && options.password.length > 0) {
    env["OPENCODE_SERVER_PASSWORD"] = options.password;
    env["OPENCODE_PASSWORD"] = options.password;
  }
  const proc = Bun.spawn(cmd, {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
    env,
  });
  return proc.exited;
}

export async function exportSessionViaCli(
  config: OpenCodeServerConfig,
  sessionId: SessionId,
  directory: string,
): Promise<SessionExportPayload> {
  const url = normalizeServerUrl(config.url);
  const env: Record<string, string | undefined> = { ...process.env };
  if (config.password !== undefined && config.password.length > 0) {
    env["OPENCODE_SERVER_PASSWORD"] = config.password;
    env["OPENCODE_PASSWORD"] = config.password;
  }

  const proc = Bun.spawn(["opencode", "session", "export", sessionId, "--server", url], {
    cwd: directory,
    stdout: "pipe",
    stderr: "pipe",
    env,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  if (exitCode !== 0) {
    throw new TeleportError("opencode_server_error", `opencode session export failed: ${stderr.trim()}`, {
      sessionId,
      remoteUrl: url,
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new TeleportError("invalid_bundle", "opencode session export returned invalid JSON.");
  }
  return parseSessionExportPayload(parsed);
}
