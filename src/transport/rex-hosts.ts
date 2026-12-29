import { TeleportError } from "../core/index";

export interface RexHostEntry {
  readonly label: string;
  readonly endpoint: string;
  readonly this_machine?: boolean;
  readonly reached?: boolean;
}

export interface RexHostsResult {
  readonly home: RexHostEntry;
  readonly hosts: readonly RexHostEntry[];
  readonly warnings: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseRexHostsList(raw: unknown): RexHostsResult {
  if (!isRecord(raw)) throw new TeleportError("transport_error", "rex hosts list --json returned non-object.");
  const home = raw["home"];
  const hosts = raw["hosts"];
  if (!isRecord(home) || typeof home["endpoint"] !== "string") {
    throw new TeleportError("transport_error", "rex hosts list --json: missing home.endpoint.");
  }
  if (!Array.isArray(hosts)) {
    throw new TeleportError("transport_error", "rex hosts list --json: hosts is not an array.");
  }
  const parsedHosts: RexHostEntry[] = hosts.map((h, i) => {
    // Rex 1.0.1 wraps each entry as {"host":{label,...}}; fall back to flat for older formats.
    const inner = isRecord(h) && isRecord(h["host"]) ? h["host"] : h;
    if (!isRecord(inner) || typeof inner["label"] !== "string" || typeof inner["endpoint"] !== "string") {
      throw new TeleportError("transport_error", `rex hosts list --json: host[${i}] missing label or endpoint.`);
    }
    return {
      label: inner["label"],
      endpoint: inner["endpoint"],
      ...(typeof inner["this_machine"] === "boolean" ? { this_machine: inner["this_machine"] } : {}),
      ...(typeof inner["reached"] === "boolean" ? { reached: inner["reached"] } : {}),
    };
  });
  return {
    home: { label: typeof home["label"] === "string" ? home["label"] : "", endpoint: home["endpoint"] },
    hosts: parsedHosts,
    warnings: Array.isArray(raw["warnings"]) ? (raw["warnings"] as string[]) : [],
  };
}
