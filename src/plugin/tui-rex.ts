import { isAbsolute } from "node:path";
import type { Plugin } from "@opencode/plugin/tui";
import type { RexHost } from "../transport/index";
import { SLASH_USAGE, type ParsedSlashArgs } from "./commands";
import { TeleportRpc } from "./rpc";
import { extractRpcError, resolveActiveSession, type TuiTeleportCallbacks } from "./tui-actions";

/** Longer than the server takes to give up on Rex, so only a stuck or older server is cut off here. */
const HOSTS_TIMEOUT_MS = 3_000;

export interface RexHostList {
  readonly hosts: readonly RexHost[];
  readonly error?: string;
}

/** The repository's directory on each host, kept across restarts once a push there has worked. */
export interface RexDirectories {
  get(host: string, localDirectory: string): string | undefined;
  set(host: string, localDirectory: string, remoteDirectory: string): void;
}

export function createRexDirectories(context: Plugin.Context): RexDirectories {
  const [saved, update] = context.storage.store<{ directories: Record<string, string> }>("rex-directories", {
    initial: { directories: {} },
  });
  const key = (host: string, localDirectory: string): string => `${host}:${localDirectory}`;
  return {
    get: (host, localDirectory) => saved.directories[key(host, localDirectory)],
    set: (host, localDirectory, remoteDirectory) => {
      void update((draft) => {
        draft.directories[key(host, localDirectory)] = remoteDirectory;
      }).catch(() => {});
    },
  };
}

/** The user's Rex hosts as the opencode server sees them. Never throws and never waits longer than the limit. */
export async function loadRexHosts(context: Plugin.Context): Promise<RexHostList> {
  const { location } = resolveActiveSession(context);
  const rpc = context.client.rpc(TeleportRpc);
  const late = Bun.sleep(HOSTS_TIMEOUT_MS).then((): RexHostList => ({ hosts: [], error: "Rex did not answer in time." }));
  const asked = (async (): Promise<RexHostList> => {
    try {
      return (await rpc.rex_hosts({}, location !== undefined ? { location } : undefined)) as RexHostList;
    } catch (err) {
      return { hosts: [], error: extractRpcError(err).message };
    }
  })();
  return Promise.race([asked, late]);
}

/** Matches a typed host against the list, so a mistyped subcommand is not taken for a machine. */
export async function findNamedHost(context: Plugin.Context, wanted: string): Promise<string | undefined> {
  const { hosts, error } = await loadRexHosts(context);
  const found = hosts.find((h) => h.label === wanted) ?? hosts.find((h) => h.label.toLowerCase() === wanted.toLowerCase());
  if (found !== undefined) return found.label;
  const known = hosts.length > 0 ? `Your Rex hosts: ${hosts.map((h) => h.label).join(", ")}.` : "You have no Rex hosts.";
  context.ui.toast.show({
    title: "Teleport",
    message: `'${wanted}' is not a /teleport command or a Rex host. ${error ?? known} Use: ${SLASH_USAGE}.`,
    variant: "warning",
    duration: 8000,
  });
  return undefined;
}

/**
 * Fills in where the repository is on the host: as given, as it worked last time, or as the user answers now. A push
 * resets that directory, so it is never guessed.
 */
export async function withRemoteDirectory(
  context: Plugin.Context,
  parsed: ParsedSlashArgs,
  host: string,
  cb: TuiTeleportCallbacks,
): Promise<ParsedSlashArgs | undefined> {
  const localDirectory = resolveActiveSession(context).location?.directory ?? "";
  const known = parsed.remoteDir ?? cb.rexDirectories?.get(host, localDirectory);
  const answer =
    known ??
    (await context.ui.dialog.prompt({
      title: `Where is this repository on ${host}?`,
      description: "The path of its clone there. Teleport puts this workspace in it and remembers the path.",
      value: localDirectory,
    }));
  const remoteDir = answer?.trim();
  if (remoteDir === undefined || remoteDir.length === 0) return undefined;
  if (!isAbsolute(remoteDir)) {
    context.ui.toast.show({ title: "Teleport", message: `Give the full path on ${host}, starting with /.`, variant: "warning" });
    return undefined;
  }
  return { ...parsed, rexHost: host, remoteDir };
}
