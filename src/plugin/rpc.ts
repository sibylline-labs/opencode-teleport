import { Rpc } from "@opencode/plugin/rpc";

export const TELEPORT_RPC_ID = "opencode-teleport" as const;

const TELEPORT_ERROR_SCHEMA = {
  type: "object",
  properties: {
    code: { type: "string" },
  },
  required: ["code"],
  additionalProperties: false,
} as const;

export const TeleportRpc = Rpc.define({
  id: TELEPORT_RPC_ID,
  methods: {
    receive: {
      input: {
        type: "object",
        properties: {
          bundle: { type: "object" },
          force: { type: "boolean" },
        },
        required: ["bundle"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          session_id: { type: "string" },
          directory: { type: "string" },
          head_sha: { type: "string" },
          lease_id: { type: "string" },
        },
        required: ["session_id", "directory", "head_sha", "lease_id"],
        additionalProperties: false,
      },
      errors: {
        teleport_error: TELEPORT_ERROR_SCHEMA,
      },
    },
    export: {
      input: {
        type: "object",
        properties: {
          session_id: { type: "string" },
          base_sha: { type: "string" },
          max_untracked_bytes: { type: "number" },
        },
        required: ["session_id"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          repo: { type: "object" },
          git_bundle: { anyOf: [{ type: "string" }, { type: "null" }] },
          worktree_patch: { type: "string" },
          staged_patch: { type: "string" },
          unstaged_patch: { type: "string" },
          untracked_archive: { anyOf: [{ type: "string" }, { type: "null" }] },
          lease: { type: "object" },
        },
        required: ["repo", "git_bundle", "worktree_patch", "untracked_archive", "lease"],
        additionalProperties: false,
      },
      errors: {
        teleport_error: TELEPORT_ERROR_SCHEMA,
      },
    },
    status: {
      input: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          directory: { type: "string" },
          branch: { type: "string" },
          head_sha: { type: "string" },
          dirty_count: { type: "number" },
          leases: { type: "object" },
        },
        required: ["directory", "branch", "head_sha", "dirty_count", "leases"],
        additionalProperties: false,
      },
      errors: {
        teleport_error: TELEPORT_ERROR_SCHEMA,
      },
    },
  },
  events: {},
});
