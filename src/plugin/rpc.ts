import { Rpc } from "@opencode/plugin/rpc";
import { REX_HOSTS_METHOD } from "./rpc-rex";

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
      errors: { teleport_error: TELEPORT_ERROR_SCHEMA },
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
      errors: { teleport_error: TELEPORT_ERROR_SCHEMA },
    },
    status: {
      input: { type: "object", properties: {}, additionalProperties: false },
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
      errors: { teleport_error: TELEPORT_ERROR_SCHEMA },
    },
    rex_hosts: REX_HOSTS_METHOD,
    push: {
      input: {
        type: "object",
        properties: {
          session_id: { type: "string" },
          invoked_as: { type: "string" },
          rex_host: { type: "string" },
          clean: { type: "boolean" },
          resume: { type: "boolean" },
          force: { type: "boolean" },
          remote_url: { type: "string" },
          remote_dir: { type: "string" },
          cloud_url: { type: "string" },
          ssh_host: { type: "string" },
          transport: { type: "string" },
        },
        required: ["session_id"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          session_id: { type: "string" },
          run_id: { type: "string" },
          lease_id: { type: "string" },
          branch: { type: "string" },
          head_sha: { type: "string" },
          remote_url: { type: "string" },
          remote_directory: { type: "string" },
          transport: { type: "string" },
          attach_command: { type: "array", items: { type: "string" } },
          attach_expires_at: { type: "string" },
          resumed: { type: "boolean" },
          clean: { type: "boolean" },
          bus: { type: "string" },
        },
        required: [
          "session_id",
          "lease_id",
          "branch",
          "head_sha",
          "remote_url",
          "remote_directory",
          "transport",
          "attach_command",
          "resumed",
          "clean",
        ],
        additionalProperties: false,
      },
      errors: { teleport_error: TELEPORT_ERROR_SCHEMA },
    },
    pull: {
      input: {
        type: "object",
        properties: {
          session_id: { type: "string" },
          run_id: { type: "string" },
          clean: { type: "boolean" },
          resume: { type: "boolean" },
          force: { type: "boolean" },
          remote_url: { type: "string" },
          remote_dir: { type: "string" },
          cloud_url: { type: "string" },
          ssh_host: { type: "string" },
          transport: { type: "string" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          session_id: { type: "string" },
          run_id: { type: "string" },
          lease_id: { type: "string" },
          branch: { type: "string" },
          head_sha: { type: "string" },
          message_count: { type: "number" },
          clean: { type: "boolean" },
          resumed: { type: "boolean" },
          model_remap: { type: "object" },
          model_warning: { type: "string" },
          bus: { type: "string" },
        },
        required: ["session_id", "lease_id", "branch", "head_sha", "message_count", "clean", "resumed"],
        additionalProperties: false,
      },
      errors: { teleport_error: TELEPORT_ERROR_SCHEMA },
    },
    sessions: {
      input: {
        type: "object",
        properties: {
          current_session_id: { type: "string" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          directory: { type: "string" },
          branch: { type: "string" },
          head_sha: { type: "string" },
          dirty_count: { type: "number" },
          detached: { type: "boolean" },
          cloud_authenticated: { type: "boolean" },
          cloud_api_url: { type: "string" },
          leases: { type: "object" },
          sessions: { type: "array", items: { type: "object" } },
        },
        required: [
          "directory",
          "branch",
          "head_sha",
          "dirty_count",
          "detached",
          "cloud_authenticated",
          "cloud_api_url",
          "leases",
          "sessions",
        ],
        additionalProperties: false,
      },
      errors: { teleport_error: TELEPORT_ERROR_SCHEMA },
    },
    offload: {
      input: {
        type: "object",
        properties: {
          session_ids: { type: "array", items: { type: "string" } },
          rex_host: { type: "string" },
          remote_dir: { type: "string" },
          clean: { type: "boolean" },
          resume: { type: "boolean" },
          force: { type: "boolean" },
          cloud_url: { type: "string" },
        },
        required: ["session_ids"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          succeeded: { type: "array", items: { type: "object" } },
          failed: { type: "array", items: { type: "object" } },
        },
        required: ["succeeded", "failed"],
        additionalProperties: false,
      },
      errors: { teleport_error: TELEPORT_ERROR_SCHEMA },
    },
    login: {
      input: {
        type: "object",
        properties: {
          cloud_url: { type: "string" },
          device_name: { type: "string" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          api_url: { type: "string" },
          name: { type: "string" },
          expires_at: { type: "string" },
        },
        required: ["api_url"],
        additionalProperties: false,
      },
      errors: { teleport_error: TELEPORT_ERROR_SCHEMA },
    },
  },
  events: {
    progress: {
      schema: {
        type: "object",
        properties: {
          session_id: { type: "string" },
          operation: { type: "string" },
          stage: { type: "string" },
          message: { type: "string" },
          run_id: { type: "string" },
        },
        required: ["session_id", "operation", "stage", "message"],
        additionalProperties: false,
      },
    },
    login_prompt: {
      schema: {
        type: "object",
        properties: {
          verification_uri: { type: "string" },
          user_code: { type: "string" },
        },
        required: ["verification_uri", "user_code"],
        additionalProperties: false,
      },
    },
    lease_blocked: {
      schema: {
        type: "object",
        properties: {
          session_id: { type: "string" },
          state: { type: "string" },
          message: { type: "string" },
          run_id: { type: "string" },
          remote_url: { type: "string" },
        },
        required: ["session_id", "state", "message"],
        additionalProperties: false,
      },
    },
  },
});
