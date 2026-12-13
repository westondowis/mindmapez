# MindMeld

## Choose the client

- **Full application** — Run `npm ci` and `npm run dev` with Node 22.15+ or Node 24. Open http://localhost:8080. The app includes the graph, search, accounts, uploads and connectors. Local development can use embedded PGlite. Configure authentication and a persistent PostgreSQL database before serving multiple users.
- **GitHub Pages** — A standalone notes client under `pages/`. Serve these files over HTTPS or localhost. The deployment workflow publishes this directory on main after the checks pass. It does not deploy the database-backed application.

## Protect your notes

Use a **private data repository** separate from the public source repository. Both clients can write a snapshot to `data/app_data.json` and Git history retains previous contents. A public destination publishes your notes. Use a fine-grained token for only the data repository with Contents read and write. Tokens last for the tab session.

On Pages, save locally first. Connect to the same owner, repository and branch to resume pending changes. Use Download before resolving conflicting versions. Sync offers LOCAL to replace GitHub or REMOTE to replace the device copy. Cancel keeps both. Disconnect returns to device-only notes. The full application's Settings screen requires an explicit push to enable automatic backup. Choose a separate destination per account.

In the full application, use Settings → Backup & restore → Export JSON. Restore from file previews counts before replacement. A failed restore rolls back. The three most recent pre-restore or pre-reset snapshots are kept in the account database. Recovery itself creates a snapshot. Keep independent downloads for longer retention. Backups include memory content and tags, not authentication or connector credentials. One snapshot supports 8,000 branches, 8,000 memories and 2,000 datasets with up to 100,000 rows each. GitHub uploads have a 900,000 byte limit. Drive uses a 900,000 character limit. The host can impose a smaller request limit.

## Test and release

Run `npm run typecheck`, `npm run lint`, `npm test`, `npm run test:pages` and `npm run build`. The Pages test runs headless Chrome on Windows and Playwright Chromium elsewhere (`npx playwright install chromium`). It intercepts GitHub calls and uses synthetic data.

Builds produce the Vercel output without changing a production database. Back up the target database and run `npm run db:migrate` with the intended DATABASE_URL before releasing the new full app. Migration 0022 adds restore history and capture retry IDs. PGlite applies migrations on initialization. For a rollback, revert the application first and keep the additive schema. The optional down migration deletes restore history and request IDs, so archive them before using it.
