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

/**
 * Refuses a host that `rex hosts check <label> --json` did not find reachable. The command exits 0 whatever it
 * finds, so only `status` says. A reachable host carries a `detail` only when its address now leads to another machine.
 */
export function assertRexHostUsable(raw: unknown, label: string): void {
  const entry = hostEntries(raw, "rex hosts check --json").find((h) => isRecord(h) && h["label"] === label);
  const status = isRecord(entry) && typeof entry["status"] === "string" ? entry["status"] : "no answer";
  const detail = isRecord(entry) && typeof entry["detail"] === "string" ? entry["detail"].trim() : "";
  if (status !== "reachable") {
    const why = detail.length > 0 ? `${status} (${detail})` : status;
    throw new TeleportError("transport_error", `Rex host '${label}' cannot be reached: ${why}. Nothing was sent.`);
  }
  if (detail.length > 0) {
    throw new TeleportError(
      "transport_error",
      `Rex host '${label}' may not be the machine you added: ${detail}. Nothing was sent. Confirm the machine, then run 'rex hosts edit ${label}'.`,
    );
  }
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
