/**
 * The architecture rules for this repository. It is one published package, a CLI and an OpenCode plugin:
 * it deploys nothing, so it owns no domain object and no store.
 */
import { defineArchetype, defineEstate } from "@sibylline-labs/pragma";

export const Library = defineArchetype("Library", {
  summary: "A published package. It deploys nothing, so it owns no domain object and no store.",
  graph: { owns: "none" },
  overrides: { mode: "deny" },
});

export default defineEstate({ name: "opencode-teleport", archetypes: [Library] });
