/** How `eris` runs this repo. `eris` reads it as text, so every value is a literal. Architecture is in `pragma.ts`. */
export default {
  kind: "root",
  service: "opencode-teleport",
  repo: { github: "opencode-teleport" },
  discover: { language: "typescript", paths: ["src", "bin"] },
  ci: {
    local: {
      command: "bun run ci",
      gates: {
        typecheck: "bun run typecheck",
        lint: "bun run lint",
        "pragma-lint": "bun run lint:pragma",
        test: "bun test",
        "npm-pack": "bun scripts/ci.ts --only npm-pack",
        secrets: "bun scripts/ci.ts --only secrets",
      },
    },
  },
};
