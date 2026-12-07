# Ecosystem Submissions Pack

Ready-to-submit diffs, metadata, and upstream comments for distributing `@sibylline-labs/opencode-teleport` across the OpenCode ecosystem. Nothing in this file touches external repositories automatically; follow the launch order below after merging and publishing `v0.1.0` to npm.

## 0. Launch Order (Prerequisites)

1. **Configure npm Trusted Publishing** on [npmjs.com](https://www.npmjs.com) for `@sibylline-labs/opencode-teleport` (Package Settings -> Trusted Publisher -> GitHub Actions):
   - **Organization / user**: `sibylline-labs`
   - **Repository**: `opencode-teleport`
   - **Workflow filename**: `release.yml`
   - **Environment**: *(leave blank)*
2. **Cut the `v0.1.0` release** (triggers `.github/workflows/release.yml` via OIDC — zero long-lived npm tokens):
   ```bash
   git tag v0.1.0 main && git push origin v0.1.0
   ```
   Or test with a pre-release dispatch first:
   ```bash
   gh workflow run release.yml --repo sibylline-labs/opencode-teleport --ref main -f tag=v0.1.0-rc.1 -f prerelease=true
   ```
3. **Confirm npm availability**:
   ```bash
   npm view @sibylline-labs/opencode-teleport version
   ```
4. **Submit the three external entries below** (`anomalyco/opencode`, `opendock.net`, and `anomalyco/opencode#51599`).

---

## 1. OpenCode Ecosystem Docs PR (`anomalyco/opencode`)

- **Target repo**: `anomalyco/opencode`
- **Target branch**: `dev` (default branch)
- **Target file**: `services/site/src/docs/v1/content/ecosystem.mdx`
  *(Note: `/docs/ecosystem` redirects to `/v1/docs/ecosystem` in `services/site/src/docs/middleware.ts`; the V1 ecosystem MDX page is the live canonical directory.)*
- **Validation command** (per `services/site/src/docs/AGENTS.md`):
  ```bash
  cd services/site && bun typecheck && bun run build
  ```

### Unified Diff (`services/site/src/docs/v1/content/ecosystem.mdx`)

```diff
diff --git a/services/site/src/docs/v1/content/ecosystem.mdx b/services/site/src/docs/v1/content/ecosystem.mdx
index 0000000..1111111 100644
--- a/services/site/src/docs/v1/content/ecosystem.mdx
+++ b/services/site/src/docs/v1/content/ecosystem.mdx
@@ -46,6 +46,7 @@
 | [opencode-goal-plugin](https://github.com/willytop8/OpenCode-goal-plugin)                          | Session-scoped `/goal` workflow that keeps objectives in context and auto-continues until complete                               |
 | [@tavily/opencode-plugin](https://github.com/tavily-ai/skills/tree/main/.opencode-plugin)          | Web search, extraction, crawling, and deep research via the Tavily CLI                                                           |
 | [opencode-supabase](https://github.com/supabase-community/opencode-supabase)                       | Supabase plugin for OpenCode: account login, Management API tools, bundled Supabase agent skills, and guided Supabase MCP setup. |
+| [@sibylline-labs/opencode-teleport](https://github.com/sibylline-labs/opencode-teleport)           | Lossless bidirectional `local <-> remote` teleportation for live OpenCode V2 sessions and dirty git workspaces over HTTP/Tailscale/SSH |
 
 ---
 
```

### PR Title

```text
docs(ecosystem): add @sibylline-labs/opencode-teleport plugin
```

### PR Description

```markdown
Adds [`@sibylline-labs/opencode-teleport`](https://github.com/sibylline-labs/opencode-teleport) to the Plugins table in `services/site/src/docs/v1/content/ecosystem.mdx`.

- **What it is**: Open-source (MIT) OpenCode V2 server plugin (`/teleport push|pull|cloud|local|status`, prompt-admission single-writer lease guard, and `opencode-teleport` RPC) + standalone `teleport` CLI.
- **What it does**: Teleports a live OpenCode V2 session transcript together with unpushed git commits, staged/unstaged diffs, and untracked files between a local checkout and any remote `opencode serve` over HTTP/HTTPS, Tailscale, or SSH, with fail-closed secret scanning and rollback on failure.
- **Package**: `https://www.npmjs.com/package/@sibylline-labs/opencode-teleport`
```

---

## 2. OpenDock Listing (`opendock.net`)

- **Auto-discovery**: OpenDock ([`qunqin24/opendock`](https://github.com/qunqin24/opendock)) crawls npm daily for packages carrying the `"opencode-plugin"` keyword (already present in `package.json`).
- **Immediate submission URL**: `https://www.opendock.net/submit` (requires `@sibylline-labs/opencode-teleport` to be published on npm first).
- **Form input**:
  - **npm package**: `@sibylline-labs/opencode-teleport`
- **Category note**: OpenDock's heuristic (`scripts/lib/categories.mjs`) matches `git` (`Git & VCS`) via the `git` keyword/description. If you prefer `Sandbox & Infra` (`infra`), submit a category request after listing at `https://www.opendock.net/submit?type=category`.

### Verified `package.json` Metadata Checklist

- `name`: `@sibylline-labs/opencode-teleport`
- `license`: `MIT`
- `keywords`: includes `"opencode"`, `"opencode-plugin"`, `"teleport"`, `"git"`, `"remote-dev"`, `"cli"`
- `repository`: `git+https://github.com/sibylline-labs/opencode-teleport.git`
- `homepage`: `https://github.com/sibylline-labs/opencode-teleport#readme`
- `bugs`: `https://github.com/sibylline-labs/opencode-teleport/issues`
- `README.md`: includes V2 `opencode plugin add @sibylline-labs/opencode-teleport` and `opencode.json` setup snippets for OpenDock's README parser.

---

## 3. Upstream Comment (`anomalyco/opencode#51599`)

- **Target issue**: `https://github.com/anomalyco/opencode/issues/51599` (*`[FEATURE]: Plugin API: bridge session revert, and expose server self-endpoint to plugins`*)
- **Context**: Both `OpeOginni` and `ryanmeador` have already endorsed a host-bound authenticated `ctx.client` for server plugins. The comment below adds concrete production evidence from building `@sibylline-labs/opencode-teleport` on `opencode v2.3.2`.

### Ready-to-Post Comment

```markdown
+1 for a host-bound, pre-authenticated `ctx.client` (or bridged `session.export` / `session.import` on `ctx.session`) from another shipped OpenCode V2 server plugin.

We just open-sourced [`@sibylline-labs/opencode-teleport`](https://github.com/sibylline-labs/opencode-teleport) (MIT) to move live sessions + dirty git workspaces bidirectionally between local and remote `opencode serve` instances, and ran directly into the exact same two gaps on `opencode v2.3.2`:

### 1. Server self-endpoint discovery (`ctx.client`)

Our `/teleport push|pull` slash command runs inside the server plugin (`Plugin.define` -> `ctx.command.transform`), but to quiesce (`POST /api/session/:id/interrupt?resume=false` + `POST /api/experimental/session/:id/wait`) and export/import the hosting server's own session, the plugin currently has to require users to manually configure `localServerUrl` / `OPENCODE_SERVER_URL` and `OPENCODE_SERVER_PASSWORD` in `opencode.json` or env (`src/plugin/commands.ts`).

As noted above, this breaks `opencode --standalone` (ephemeral `--port 0`, password scrubbed from env) and adds avoidable configuration friction on `opencode serve`. A host-scoped `ctx.client` authenticated to the plugin's own server instance would let `/teleport` work out of the box in `service`, `serve`, and `--standalone` modes with zero self-URL config.

### 2. Replace-existing semantics on `session.import`

When pulling an updated transcript back onto a machine that already has the original `ses_...` ID:
- `POST /api/experimental/session/import` returns `409 ConflictError` on an existing session ID.
- The `opencode session import` CLI exits `0` without replacing existing messages.

Right now our client (`src/opencode/client.ts`) works around this by exporting an in-memory backup, calling `DELETE /api/session/:id`, re-importing via `POST /api/experimental/session/import`, and restoring the backup if the re-import fails. If `session.import` is bridged onto `ctx.client` / `ctx.session`, an explicit `replace?: boolean` (or transactional replace-in-place) option would eliminate that delete-then-import window for every session-sync and migration plugin.

Happy to test a draft PR against our two-server `opencode serve` round-trip E2E suite or contribute a focused PR once maintainers indicate whether `ctx.client` or expanded `ctx.session` methods is preferred.
```
