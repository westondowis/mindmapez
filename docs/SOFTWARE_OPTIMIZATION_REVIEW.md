# MindMeld Software & UX Optimization Review

Repository: `westondowis/mindmapez` at `main` commit `25dcd97` (v6.7.0). Review date: 2026-12-19.
Mode: read-only. No production source file was edited; this file is the only change.

## 0. How to read this report

- Every finding cites `file:line` that was opened during the review. Findings are tagged **BUG** (broken behaviour that can be shown from the code), **SEC** (security/abuse), **ENH** (an improvement, not a defect), or **UNCONFIRMED** (plausible but needs a device or runtime to prove).
- Severity is high / med / low. Roadmap items in section 6 are sized as one isolated PR each.
- Two of the bugs below (B-04 and B-12) are in the model hub I shipped in v6.6.0. They are listed on equal footing.

### Coverage and limits (read this before trusting any "no finding")

Planned parallel reviewers hit a usage limit and returned nothing, so one reviewer did everything with targeted reads. Depth therefore varies:

| Area | Depth | Notes |
| --- | --- | --- |
| App shell and navigation, Settings, Search route and server fn, Tagging (server, core, page), Hub service/crypto/migration, Assistant server fn, Auth gate, web-link extraction, Dashboard/Reflect/Memory/Timeline route state handling | **Read line by line** | Findings are well grounded |
| Nav trail, sector header actions, mesh canvas mutations, brain overview WebGL setup, capture-panel and digestion limits | **Targeted** (symbol greps plus the relevant ranges) | A full read of `mesh-canvas.tsx` (1575 lines), `brain-overview.tsx` (986), `capture-panel.tsx` (982), `voice-panel.tsx` (781) did not happen |
| Voice session state machine, nether-audio internals, synapse scoring, connector grant enforcement (`connectors/service.ts`), backup/restore, GitHub/Drive sync, custom emoji, onboarding | **Surveyed or not audited** | No assertions are made beyond what is cited. Treat as open |

## 1. Baseline health snapshot

| Check | Result here | Detail |
| --- | --- | --- |
| `npm run typecheck` | **Not run** | `typescript` is not installed in this workspace and the npm registry is blocked. Last known CI result: v6.6.0 failed typecheck on `src/lib/hub/crypto.ts` (fixed in v6.6.1); no newer CI output was seen |
| `npm run lint` | **Not run** | `eslint` is not installed. Last known state: 0 errors after v5.66 |
| `npm test` | **Partially run** | The package list ran as two groups: script tests 202 pass, 0 fail; `src` unit tests 386 total, 367 pass, 19 fail, 0 skipped. All 19 failures are `ERR_MODULE_NOT_FOUND` for packages missing here (`@electric-sql/pglite`, `zod`, `jose`, `jszip`, `three`, `@tanstack/react-start`), not assertion failures |
| Skipped tests | 1 conditional | `src/lib/connectors/connectors.test.ts:259` skips when row-level security is unavailable |
| Database-backed tests | **Never exercised in this review** | The merge tests added in v6.7.0 (`src/lib/tags-merge.test.ts`) and the connector, tagging and search suites all need pglite |

Top architectural risks, in order: (1) destructive and billing-adjacent actions with no guard (B-01, B-02); (2) server-side fetch that can be steered at internal hosts (S-01); (3) the whole graph is re-read on every edit (E-01); (4) very large single-file components that are hard to change safely.

## 2. Route, endpoint and schema map

**Routes** (`src/routes`): `/` Mesh, `/capture`, `/dashboard`, `/timeline`, `/search`, `/assistant`, `/reflect`, `/review`, `/settings`, `/tags`, `/connectors`, `/hub`, `/memory/$id`, `/login`; API: `/api/auth/*`, `/api/v1/*` (agent API), `/mcp`, `/api/bridge/actions`, `/api/settings/api-keys`, `/api/version`.

**Server functions** (`src/lib/server/*.ts`): memories, branches, search, assistant, voice, digestion, extract, vision, reviews, dashboard, memory-move, tags, connectors, hub, backup, drive-backup, persist, apps, custom-emojis, onboarding, personality, explain.

**Migrations**: 24 forward files `0001`–`0024`, rollbacks in `migrations/rollback/`.

## 3. Navigation and tab-by-tab matrix

**The tab set in the code differs from the one in the review brief.** The desktop rail has eight destinations (Mesh, Capture, Dashboard, Timeline, Search, Assistant, Reflect, Review) plus Settings (`src/components/app-shell.tsx:34-43`, `:163-175`). The phone bottom bar has seven: Mesh, Dashboard, Capture, Search, Assistant, Review, More (`app-shell.tsx:210-219`). "More" points at `/settings`.

| Bar / tab | Items audited | Visual / UX friction | State / technical | Simplification |
| --- | --- | --- | --- | --- |
| **Phone bottom bar** (`app-shell.tsx:204-253`) | 7 links, Review badge, Mesh double-tap-home | Timeline and Reflect have **no link on phones** (B-06). Label size shrinks to 9px at 320px width (`src/styles.css:456`). Order differs from desktop (Dashboard before Capture) | Mesh double-tap fires both a timing check and `onDoubleClick` (`app-shell.tsx:110-117`, `:231-238`), so `mindmesh-home` can dispatch twice (UNCONFIRMED on device). "More" highlight matches only `/tags` and `/connectors` (`:224`), so `/hub` highlights nothing | Put Timeline and Reflect under More, or fold Reflect into Capture. Add `/hub` to the More match |
| **Desktop rail** (`app-shell.tsx:123-190`) | 8 links, Settings, avatar, Review badge | Icon-only; name comes from `title` only (`:138`) | Two `ReviewBadge` instances share one query key and poll every 30 s (`:24`) | Add visible labels on wide screens |
| **Mesh `/`** | Search, Back, Brain Overview, crumbs, sector header, canvas | Back and Brain Overview are both shown whenever depth > 0 (`src/components/brain/nav-trail.tsx:27-48`). At sector depth they lead to the same place (`mesh-canvas.tsx:1076-1085`; `goBack` is traced only partway, UNCONFIRMED at deeper levels) | Header sector actions show only at sector level: Add branch, Edit, Sort (`mesh-canvas.tsx:1250-1259`). "Edit" edits the sector (`:1257`) but reads as "edit branches" | Hide Back at sector depth; rename Edit to "Edit sector" |
| **Dashboard** | Stats, suggestions accept/dismiss, link to Timeline | Skeleton shows forever if the query fails (B-09) | Mutation has rollback (`dashboard.tsx:45`) | Surface an error card with retry |
| **Capture** | Text, voice, link, file, paste | Limits are enforced per file type (`src/lib/digestion/dispatch.ts:18,52,270,360`) | Link import: see S-01 | See section 4.2 |
| **Search** | Graph search panel, semantic search form, 2 checkboxes, 4 example chips | Two separate search boxes on one page; examples are hard-coded to golf/seller-finance (`src/routes/search.tsx:16-21`) | No error state (B-08) | One box with a "scope" toggle; build examples from the user's own tags |
| **Assistant** | Prompt form, suggestions, history | Failures are silent (B-07) | See B-07 | n/a |
| **Review** | Approve / Reject per note, action and branch selectors, badge | Not read beyond its handlers (`src/routes/review.tsx:85-164`) | Approve has `onError` (`:99`) | Survey only |
| **More / Settings** | You, Tagging, Model hub, Apps, Backup, Account memory, Plan, Sample mind | Long single column. Hub and Tagging are only reachable here | See B-01, B-02 | Group Plan/Account memory/Sample mind under an "Account" heading |

**Settings control inventory** (`src/routes/settings.tsx`): personality card and Add-memory tool (`:125-127`), Open tagging system (`:148`), Open model hub (`:158`), Connect apps & agents (`:168`), Export JSON / Import file / paste restore (`:186-253`), Upgrade to Pro or Switch to Free (`:280-286`), Reset sample mind (`:296`).

## 4. Subsystem deep dives

Each block lists Visuals, Backend, Confirmed bugs, then Optimizations. Section 5 holds the numbered bug and security list.

### 4.1 Tagging system (deep dive)

- **Visuals.** Each pill carries up to six controls in one row: grip, name, lock, count, move, delete (`src/routes/tags.tsx:162-196`). The inner buttons are 36px (`:171`, `:187`, `:195`) inside a 44px pill. Count and "via" text are 11px and 10px (`:179`, `:182`). The search placeholder is long and truncates at 320px (`:233`). Drag affordances use pointer events, so touch works, and a grip plus a move button gives a non-drag path (`:169-190`).
- **Backend.** Names are lowercased, trimmed and cut to 48 characters (`src/lib/tag-intel.ts:52`). Duplicate prevention is exact-match only; spelling variants were only flagged from v6.7.0 (`src/lib/tag-duplicates.ts`). `createTag` does not check for a spelling variant of an existing tag (`src/lib/server/tags.ts:84-99`). `autoTagText` runs a case-insensitive regex scan over every memory and branch for up to 18 candidate words per save (`src/lib/tags-core.ts:171-181`); there is no index that can serve `~*`.
- **Bugs.** B-10: the list endpoint performs writes inside a GET (`src/lib/server/tags.ts:36`). No page-level error state for the tag query (`tags.tsx` has one `onError`, `:57`).
- **Optimizations.** E-02 (warn on creating a spelling variant), E-03 (precompute recurrence counts), E-04 (list endpoint loads every link, branch and memory title on each visit, `src/lib/server/tags.ts:41-47`).

### 4.2 Capture, quick-add and digestion (targeted)

- **Backend.** Per-type size limits exist and surface as error items: 3 MB inline originals, 25 MB text and datasets, 50 MB PDFs (`dispatch.ts:18,52,270,360`). Audio over 3 MB keeps only the transcript, with a toast (`src/components/capture-panel.tsx:122-124`). Memory plan limit is checked before insert but not in a transaction (`src/lib/server/memories.ts:154`).
- **Security.** S-01 (link import) below.
- **Not assessed.** Digestion store, vision and multimodal paths were not read.

### 4.3 Search (deep dive)

- **Backend.** Server function validates and caps the query at 500 characters (`src/lib/server/search.ts:18-22`), runs tiered tag/branch/title search, optionally re-ranks the top 30 with the language model (`:48-72`). Failure of the model call falls back silently to tiered order (`:63`), which is good behaviour.
- **Visuals.** Two boxes plus two checkboxes (`search.tsx:35-36`, `:73-80`). The semantic query input has no accessible label, only a placeholder (`:63-68`).
- **Bugs.** B-08 (no error state). The setting text promises Pro-only advanced search (`settings.tsx:271-272`) but the server function has no plan check (`src/lib/server/search.ts:17-73`), so the claim is not enforced.
- **Optimizations.** `ensureUserSettings` runs a write on every search (`:26`). Titles and snippets go into the prompt without delimiters (`:48-59`); injection can only reorder the user's own memories or change the one-line interpretation, so impact is low.

### 4.4 3D brain and 2D mesh (targeted)

- **Visuals.** Sector header actions are tidy (`mesh-canvas.tsx:1250-1259`). The header is height-capped and scrollable (`styles.css:468-473`).
- **Backend / state.** Each of the ten mutations in the canvas invalidates `["graph"]` on success (`mesh-canvas.tsx:783,803,874,...`), and `getGraph` re-reads every memory, branch and connection with no limit (`src/lib/server/memories.ts:407-447`). E-01.
- **WebGL.** Listener cleanup is symmetrical (`brain-overview.tsx:613-623`, `mesh-canvas.tsx:1051-1052,1072-1073,1137-1138`) and geometry is disposed (`brain-overview.tsx:202-203`). No `webglcontextlost` / `webglcontextrestored` handler exists anywhere in `src` (UNCONFIRMED impact: iOS can drop the context when the PWA is backgrounded). The canvas is set up at `brain-overview.tsx:874`.

### 4.5 Assistant, voice and audio (targeted; voice internals not audited)

- **iOS capture.** The v6.3.0 fix is in place: the sound-effects engine no longer forces `"playback"` while a voice session holds `"play-and-record"` (`src/lib/nether-audio.ts:557-560`). Speech output sets the session at `src/lib/voice-synth.ts:251`.
- **Bugs.** B-07 (assistant failures are silent). B-11 (prompt is unbounded, `src/lib/server/assistant.ts:39-43`). The user message is stored before the model call (`:47-50`), so a failed call leaves an unanswered message in history.
- **Plan claim.** The Plan text says Pro unlocks the assistant (`settings.tsx:271-272`); no plan check exists in `assistant.ts`.

### 4.6 Auth, data, backup and connectors (targeted)

- **Auth gate.** `RequireAuth` stops waiting after 6 seconds and then treats a still-unknown session as signed out (`src/components/require-auth.tsx:6,17,28-44`). B-05.
- **Agent API.** CORS is `*` (`src/lib/agent-api/http.ts:27`), acceptable for bearer-token endpoints with no cookies. No request rate limiting exists in `src/lib/agent-api`, `src/lib/connectors` or the MCP route (grep found none). Better-Auth's own limiter was not verified (UNCONFIRMED).
- **Connector kind.** Token authentication only accepts `kind = 'mcp_static'` (`src/lib/connectors/service.ts:87`), so model-hub agent connectors cannot be used as API tokens even though they share the table.
- **Not assessed.** Backup/restore integrity, GitHub and Drive sync, grant enforcement internals.

### 4.7 Model hub (v6.6.0, my own code)

- **Bugs.** B-04 and B-12 below.
- **Design notes.** Provider keys are sealed with AES-GCM using `HUB_KEY_SECRET`, falling back to `BETTER_AUTH_SECRET` (`src/lib/hub/crypto.ts:23-25`). Rotating the auth secret therefore makes every saved provider key unreadable until re-entered.

## 5. Confirmed findings

### Bugs

| ID | Sev | Where | What and why it matters | Fix direction |
| --- | --- | --- | --- | --- |
| B-01 | **high** | `src/routes/settings.tsx:296`, `src/lib/server/dashboard.ts:138-144`, `src/lib/server/seed.ts:137-146` | "Reset sample mind" is one tap with no confirmation and replaces the whole mesh. `resetMind` runs seven unguarded statements, not in a transaction (`seed.ts:138-145`); a failure part-way leaves a half-deleted account. It also deletes `user_settings` (`:144`), which holds plan and settings, and leaves tags, reviews and hub data untouched | Confirm dialog naming the counts; wrap in one transaction; keep plan |
| B-02 | **high** | `src/lib/server/dashboard.ts:125-136`, `src/routes/settings.tsx:284` | Any signed-in user can switch themselves to Pro with one button; no payment or entitlement check. The validator accepts any string (`:126`), which is written straight into `plan`. The 500-memory limit (`src/lib/types.ts:205`) is the only enforced difference | Gate on a billing entitlement; validate to `free`/`pro`; hide the button until billing exists |
| B-04 | **high** | `migrations/0023_model_hub.sql:16` | `model_agents.home_branch_id` cascades on branch delete. Deleting a model's branch (or `resetMind`, `seed.ts:143`) silently deletes the model, its sealed key and its chats' transcripts, while its connector row stays in `/connectors` | Change to `on delete set null` or `restrict`, and handle the missing branch in the hub |
| B-05 | med | `src/components/require-auth.tsx:6,17,44` | A slow session response (over 6 s, plausible on a phone) redirects a signed-in user to the login page | Keep the spinner until the request settles; redirect only on a definite "no session" |
| B-06 | med | `src/components/app-shell.tsx:210-219`, `:34-43` | Phones have no link to Reflect (`grep` finds no link outside the rail) and Timeline is reachable only from a Dashboard link (`dashboard.tsx:185`) | See section 3 |
| B-07 | med | `src/routes/assistant.tsx:42-48`, `src/routes/reflect.tsx:32-39` | `onSuccess` ignores `res.ok`; neither mutation has `onError`. Reflect swallows the "Free plan limit reached" message and shows nothing. Assistant clears the prompt on a failed ask | Check `res.ok`, toast `res.error`, add `onError` |
| B-08 | med | `src/routes/search.tsx:37`, `:93-104` | Semantic search mutation has no error handling or error display; a network failure looks like "nothing happened" | Add `search.isError` message with retry |
| B-09 | med | `src/routes/dashboard.tsx:67`, `src/routes/memory.$id.tsx:55` | `q.isPending \|\| !d` renders the skeleton forever when the request fails, because `isPending` is false but data is missing | Add an explicit error branch |
| B-10 | low | `src/lib/server/tags.ts:36` | A GET handler writes (`backfillTags`), and `getGraph` and `searchMemories` also call `ensureUserSettings` writes on reads (`memories.ts:411`, `search.ts:26`) | Move first-run writes to sign-in or a POST |
| B-11 | med | `src/lib/server/assistant.ts:39-43` | Prompt has no length cap (search caps at 500) and is stored and sent to the model as-is; large input costs money and bloats history | Cap at a sensible limit with a clear error |
| B-12 | med | `src/lib/hub/service.ts:294`, `:313`, `:319` | The user message is saved before the provider call; if the provider errors, the message stays in the transcript and a retry saves it again, so the model later sees duplicated turns | Save both turns after success, or mark failed turns and skip them |
| B-13 | low | `src/routes/memory.$id.tsx:44-47`, `:138` | "Remove this memory" deletes on one tap with no confirm and no undo; the mutation has no `onError` | Confirm or offer undo |
| B-14 | low | `src/components/require-auth.tsx:38` | Splash screen says "MindMesh AI"; the product is named MindMeld elsewhere | Use the shared brand constant |

### Security

| ID | Sev | Where | What | Fix direction |
| --- | --- | --- | --- | --- |
| S-01 | **high** | `src/lib/server/extract-web.ts:39-70`, `:168`, `:177-178` | Link import checks only the literal host name. `redirect: "follow"` (`:168`) means a public URL can redirect to an internal address that was never checked. A hostname that resolves to a private address passes (no DNS check). The whole body is buffered (`:177`) before the 1.8 MB cut (`:178`), so a huge response is held in memory | Resolve and check every hop, follow redirects manually, stream with a byte cap, add the 100.64.0.0/10 range |
| S-02 | low | no rate limiting found in agent API, MCP route or hub send (`src/lib/server/hub.ts`) | A leaked key or runaway client can drive provider spend | Per-user request budgets (UNCONFIRMED for Better-Auth routes) |

### Enhancements

| ID | Area | Where | Opportunity |
| --- | --- | --- | --- |
| E-01 | Performance | `memories.ts:407-447`, `mesh-canvas.tsx:783-1000` | Every edit refetches the whole graph. Patch the cache for single-item edits; page or summarise very large graphs |
| E-02 | Tagging | `src/lib/server/tags.ts:84-99` | Warn when a new tag matches an existing spelling variant, before creating it |
| E-03 | Tagging | `tags-core.ts:171-181` | Replace per-word regex scans with an indexed search or cached counts |
| E-04 | Tagging | `src/lib/server/tags.ts:41-47` | Do not load every link and memory title for the list; fetch labels on demand |
| E-05 | Navigation | `app-shell.tsx:210-219` | Make desktop and phone order consistent; show text labels on wide screens |
| E-06 | Search | `search.tsx:16-21,52-80` | Merge the two search boxes; derive examples from the user's data |
| E-07 | Tag page | `tags.tsx:171,187,195` | Raise inner buttons to 44px or collapse to a menu on narrow screens |
| E-08 | Styling | `styles.css:456` | Raise the minimum tab label from 9px |
| E-09 | Reliability | `brain-overview.tsx:874` | Add WebGL context-loss recovery |
| E-10 | Plan copy | `settings.tsx:271-272` | Either enforce the Pro claims or reword them |
| E-11 | Code health | `mesh-canvas.tsx` (1575 lines), `brain-overview.tsx` (986), `capture-panel.tsx` (982), `voice-panel.tsx` (781) | Split into hooks and subcomponents before the next feature lands |
| E-12 | Hub | `crypto.ts:23-25` | Require a dedicated `HUB_KEY_SECRET` so rotating the auth secret cannot lock out saved keys |

## 6. Prioritized action roadmap (one PR each)

**P0, broken or high-risk**

1. Guard "Reset sample mind": confirm dialog, single transaction, keep plan (B-01).
2. Stop self-serve Pro: validate the value and remove or gate the button (B-02).
3. Harden link import against redirect and DNS steering, and stream with a byte cap (S-01).
4. Fix the model-hub cascade so deleting a branch cannot delete a model, with a down-migration (B-04).
5. Stop redirecting signed-in users to login after the 6-second wait (B-05).
6. Add Timeline and Reflect to phone navigation (B-06).

**P1, high-impact UX**

7. Show errors for assistant, reflect and search; add `onError` everywhere a mutation lacks one (B-07, B-08).
8. Replace endless skeletons with error states on Dashboard and Memory (B-09).
9. Cap assistant prompt length (B-11) and fix duplicated hub turns (B-12).
10. Confirm or undo for memory removal (B-13).
11. Unify the two search boxes and use the user's own tags for examples (E-06).
12. Tag creation warns on spelling variants (E-02).

**P2, backend and performance polish**

13. Patch the graph cache for single edits instead of refetching everything (E-01).
14. Move first-run writes out of GET handlers (B-10).
15. Replace per-word regex scans in auto-tagging (E-03) and slim the tag list endpoint (E-04).
16. WebGL context-loss recovery (E-09) and 44px touch targets / 9px label floor (E-07, E-08).
17. Split the four 800–1600 line components (E-11).
18. Per-user rate limits on the agent API and hub (S-02); dedicated hub secret (E-12).

## 7. Completeness check

- Every route in `src/routes` appears in sections 2-3. Routes not read beyond state handling: `/capture`, `/connectors`, `/timeline` (only query state), `/login`.
- `git status` after writing this file shows only `docs/SOFTWARE_OPTIMIZATION_REVIEW.md` as untracked; no production file was changed.
- Not yet done and recommended before acting on P0: run `npm run typecheck`, `npm run lint` and the full `npm test` in an environment with dependencies installed, and re-read the "Targeted" and "Not audited" areas listed in section 0.
