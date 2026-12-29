/** The user's Rex hosts as the opencode server sees them. A failure is `error` with no hosts, never an RPC error. */
export const REX_HOSTS_METHOD = {
  input: { type: "object", properties: {}, additionalProperties: false },
  output: {
    type: "object",
    properties: {
      hosts: {
        type: "array",
        items: {
          type: "object",
          properties: {
            label: { type: "string" },
            endpoint: { type: "string" },
            problem: { type: "string" },
          },
          required: ["label"],
          additionalProperties: false,
        },
      },
      error: { type: "string" },
    },
    required: ["hosts"],
    additionalProperties: false,
  },
} as const;

/** What a push to a Rex host reads about the directory it is about to reset. Older plugins omit `fingerprint`. */
export const STATUS_OUTPUT = {
  type: "object",
  properties: {
    directory: { type: "string" },
    branch: { type: "string" },
    head_sha: { type: "string" },
    dirty_count: { type: "number" },
    fingerprint: { type: "string" },
    leases: { type: "object" },
  },
  required: ["directory", "branch", "head_sha", "dirty_count", "leases"],
  additionalProperties: false,
} as const;
