import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TeleportError } from "../core/index";
import { runRex } from "./rex-cli";

const REMOTE_SERVICE_FILE = ":~/.local/state/opencode/service.json";

/** Where the remote service listens, as the remote machine itself reaches it. */
const FORWARD_TARGETS: Readonly<Record<string, string>> = {
  "127.0.0.1": "127.0.0.1",
  localhost: "localhost",
  "0.0.0.0": "127.0.0.1",
  "[::]": "127.0.0.1",
};

export interface RemoteService {
  /** `host:port` to connect to from the remote machine. */
  readonly target: string;
  readonly password?: string;
}

/** Validates a remote `service.json`. Messages never quote the file, which holds the service password. */
export function parseRemoteService(text: string, label: string): RemoteService {
  const refuse = (why: string): never => {
    throw new TeleportError("transport_error", `opencode's service.json on Rex host '${label}' ${why}.`);
  };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return refuse("is not valid JSON");
  }
  const fields = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const url = typeof fields["url"] === "string" && URL.canParse(fields["url"]) ? new URL(fields["url"]) : null;
  if (url === null) return refuse("has no usable url");
  if (url.protocol !== "http:") return refuse("does not name an http server");
  const host = FORWARD_TARGETS[url.hostname];
  if (host === undefined) return refuse("names a server that does not listen on that machine's loopback address");
  const password = fields["password"];
  return {
    target: `${host}:${url.port || "80"}`,
    ...(typeof password === "string" && password.length > 0 ? { password } : {}),
  };
}

/**
 * Reads the remote service.json. `rex cp` can only write a file, so it lands in a new 0700 directory that is
 * removed before this returns or throws.
 */
export async function readRemoteService(label: string, session: string, signal: AbortSignal): Promise<RemoteService> {
  const dir = mkdtempSync(join(tmpdir(), "teleport-rex-"));
  try {
    const copy = join(dir, "service.json");
    await runRex(
      ["-S", label, "cp", "-s", session, REMOTE_SERVICE_FILE, copy],
      `Could not read opencode's service.json on Rex host '${label}' (is 'opencode serve --service' running there?)`,
      signal,
    );
    return parseRemoteService(readFileSync(copy, "utf8"), label);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
