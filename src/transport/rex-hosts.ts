import { TeleportError } from "../core/index";
import { runRexJson } from "./rex-cli";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hostEntries(raw: unknown, command: string): readonly unknown[] {
  if (!isRecord(raw) || !Array.isArray(raw["hosts"])) {
    throw new TeleportError("transport_error", `${command} printed no hosts array.`);
  }
  return raw["hosts"];
}

/** Labels in `rex hosts list --json`, whose entries read `{ host: { label, endpoints }, from, held }`. */
export function parseRexHostLabels(raw: unknown): string[] {
  return hostEntries(raw, "rex hosts list --json").map((entry) => {
    const host = isRecord(entry) ? entry["host"] : undefined;
    if (!isRecord(host) || typeof host["label"] !== "string") {
      throw new TeleportError("transport_error", "rex hosts list --json printed a host without a label.");
    }
    return host["label"];
  });
}

/** One of the user's Rex hosts, as a picker shows it. */
export interface RexHost {
  readonly label: string;
  readonly endpoint?: string;
  /** Why it cannot take a session; absent when it can. */
  readonly problem?: string;
}

/**
 * Reads the entries of `rex hosts check --json`. The command exits 0 whatever it finds, so only `status` says. A
 * reachable host carries a `detail` only when its address now leads to another machine.
 */
export function parseRexHostChecks(raw: unknown): RexHost[] {
  return hostEntries(raw, "rex hosts check --json").map((entry) => {
    if (!isRecord(entry) || typeof entry["label"] !== "string") {
      throw new TeleportError("transport_error", "rex hosts check --json printed a host without a label.");
    }
    const { label, endpoint } = entry;
    const status = typeof entry["status"] === "string" ? entry["status"] : "no answer";
    const detail = typeof entry["detail"] === "string" ? entry["detail"].trim() : "";
    const problem =
      status !== "reachable"
        ? `cannot be reached: ${detail.length > 0 ? `${status} (${detail})` : status}`
        : detail.length > 0
          ? `may not be the machine you added: ${detail}`
          : undefined;
    return {
      label,
      ...(typeof endpoint === "string" ? { endpoint } : {}),
      ...(problem !== undefined ? { problem } : {}),
    };
  });
}

/** Refuses a host that `rex hosts check` did not find usable. */
export function assertRexHostUsable(raw: unknown, label: string): void {
  const host = parseRexHostChecks(raw).find((h) => h.label === label);
  if (host !== undefined && host.problem === undefined) return;
  const problem = host?.problem ?? "cannot be reached: no answer";
  const fix = problem.startsWith("may not") ? ` Confirm the machine, then run 'rex hosts edit ${label}'.` : "";
  throw new TeleportError("transport_error", `Rex host '${label}' ${problem}. Nothing was sent.${fix}`);
}

/** How long a host may take to answer before a picker shows it as unreachable; a push gives it Rex's own limit. */
const LIST_HOST_TIMEOUT = "1500ms";
const LIST_TIMEOUT_MS = 2_500;

/** Every Rex host with whether it answers, within a fixed time however slow Rex or a host is. */
export async function listRexHosts(): Promise<RexHost[]> {
  const args = ["--timeout", LIST_HOST_TIMEOUT, "hosts", "check", "--json"];
  const timeout = AbortSignal.timeout(LIST_TIMEOUT_MS);
  const late = new Promise<never>((_, reject) => {
    timeout.addEventListener("abort", () => reject(new TeleportError("transport_error", "Rex did not answer in time.")), { once: true });
  });
  return parseRexHostChecks(await Promise.race([runRexJson(args, "Could not list Rex hosts", timeout), late]));
}

/**
 * The listed label `wanted` names (ignoring case, as Rex does), checked as reachable. Looking it up first matters:
 * `rex -S` dials a value it does not know as a network address.
 */
export async function resolveRexHost(wanted: string, signal: AbortSignal): Promise<string> {
  const labels = parseRexHostLabels(await runRexJson(["hosts", "list", "--json"], "Could not list Rex hosts", signal));
  const label = labels.find((l) => l === wanted) ?? labels.find((l) => l.toLowerCase() === wanted.toLowerCase());
  if (label === undefined) {
    const known = labels.length > 0 ? labels.join(", ") : "none";
    throw new TeleportError(
      "config_missing",
      `'${wanted}' is not one of your Rex hosts (known: ${known}). Pass a label from 'rex hosts list', not an address.`,
    );
  }
  const check = await runRexJson(["hosts", "check", label, "--json"], `Could not check Rex host '${label}'`, signal);
  assertRexHostUsable(check, label);
  return label;
}
