# MindMeld: agent guide

MindMeld is a personal "brain" app: memories filed into a tree of branches, grouped under sectors.
This file is for coding agents working in this repo. Keep it current when the architecture changes.

## Stack

- TanStack Start, Router and Query, React 19, Vite, Nitro. Deployed on Node.
- Better Auth for sign-in. Neon Postgres in production; PGlite (embedded Postgres) for preview and tests.
- Tailwind v4 with design tokens in `src/styles.css`. Use the token classes (`bg-card`, `text-muted-foreground`), not raw colors.

## Layout

- `src/routes/`: pages (`connectors.tsx` is "Helpers and connectors") and HTTP routes (`routes/api/*`, `routes/mcp.ts`, `routes/api/v1/$.ts`).
- `src/lib/server/`: server functions (`createServerFn`) that the pages call. Each one is wrapped in `authMiddleware`.
- `src/lib/connectors/`: agent access. Grants, scope SQL, the MCP tool server, Test connection, and the outbound approval queue.
- `src/lib/agent-api/`: the REST API under `/api/v1` and the owner's key routes under `/api/settings/api-keys`.
- `src/lib/hub/`: model connections (your own provider keys).
- `migrations/NNNN_name.sql`: forward migrations. Each one has a rollback in `migrations/rollback/NNNN_name.down.sql`.
- `src/components/brain/brain-material.ts`: `BRAIN_BUILD`, the build version shown in the app.

## Access model (the invariants)

Every agent is a **connector**: one row with its own credential, its own grants, and nothing shared.

1. **Credentials bind to one connector.** An MCP token (`mm_` + 43 chars) and a REST key (`mm_live_` + 43 chars) both
   belong to one connector. Only SHA-256 digests are stored. Plaintext is shown once, at creation.
2. **Grants are explicit.** A grant names a scope (`root`, `sector`, or `branch`) and five flags: `read`, `search`,
   `write_review`, `write_direct`, `execute`. `root` means "All branches". The wizard offers it as a toggle; the scope picker on an existing agent offers it as a row.
3. **Fail closed.** Anything outside the grant is invisible or refused. A branch the key cannot reach answers
   `403 outside_grant`, the same answer whether the branch is missing or someone else's, so it reveals nothing.
   Listings and search return only in-scope nodes. A memory's `branch_ids` are filtered to in-scope branches.
4. **One scope engine.** MCP and REST both use `connector_scope_paths` (SQL) and the same memory rule
   (`src/lib/connectors/rest-scope.ts`, `scope.ts`):
   a memory is in scope when its owner branch is in scope; an unowned memory is in scope only under a `root` grant;
   a tag grant reaches the memories it names.
5. **Writes.** `write_direct` files a memory now. `write_review` queues a suggestion for the owner. A write to a
   branch with neither flag returns `403`.
6. **Revocation is immediate.** Revoking a connector stops its MCP token and every REST key bound to it, because
   the key check joins the connector's status.
7. **The owner's session is not an agent.** A signed-in owner sees the whole brain. Agent keys never inherit that.
8. **Test connection leaves no data behind.** It runs every check inside one transaction and always rolls it back,
   so test writes never persist (`src/lib/connectors/test-connection.ts`).
9. **Every agent action is audited.** `connector_audit_logs` is hash-chained. Denials are recorded too.

## Database rules

- Access checks belong in SQL, on the same path as the data. Never filter in JavaScript after an unscoped read.
- Use `withTransaction` (from `@/lib/db`) for multi-step writes. Use `getSql()` for a single read.
- A migration that changes a table needs its rollback in `migrations/rollback/`.
- Never delete a connector's grant rows; revoke them (`revoked_at`) so the audit trail still resolves.

## Conventions

- App code imports with the `@/` alias. Test files import relative `.ts` paths and use `import type` for types.
- Server functions take a typed `validator`. Keep handlers thin; put logic in `src/lib/*` where a test can reach it.
- Never commit `.env`, credentials or `.claude/settings.local.json`.
- Every push bumps the version: `"version"` in `package.json` and `BRAIN_BUILD` in `brain-material.ts`, with a comment line.

## Commands

```sh
npm run typecheck   # tsc --noEmit
npm run lint        # eslint .
npm test            # node --test: scripts/*.test.mjs, then the src/**/*.test.ts list in package.json
npm run build       # vite build, then migrations (db:migrate)
```

Add every new test file to the `test` script in `package.json`. Tests that open a database use `openTestDb()`
from `src/lib/connectors/test-harness.ts`, which applies every file in `migrations/` in order.
CI runs all of this on each push (`.github/workflows/ci.yml`). A change is done when CI is green on the branch.
