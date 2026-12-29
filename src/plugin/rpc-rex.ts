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
