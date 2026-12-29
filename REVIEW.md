# Reviewing opencode-teleport

Check a change against these.

## Trust and secrets

- A server password goes only to the origin it was configured for, and never into a log, an error or a URL. The Rex readiness probe sends no credential.
- The secret scanner fails closed, and no refusal or error echoes a matched value.
- Untrusted input (bundles, server replies, lease files) is `unknown` until validated. Malformed input is refused, never defaulted.
- Git and SSH run argv-only, with no shell interpolation.

## Teleport safety

- A failed or interrupted push or pull leaves the previous session and workspace intact.
- Only one side holds the writer lease; every transition goes through the lease state machine.
- A change to the bundle format states whether older peers still read it.

## Structure

- `src/core/` imports no other plane and no `node:child_process`.
- Every file under `src/` stays at or below 300 lines.
- Every error code is in the catalog and has a heading in `docs/ERRORS.md`.
- Outbound HTTP uses `HeraHttp`, not a new `fetch()` call.
- What the package owns is declared in `pragma.ts` (`bun run lint:pragma`).

## Releases and hygiene

- Release jobs publish with OIDC trusted publishing and hold no registry token.
- No private tracker key, internal name or private link in the tree, commits or pull requests.
