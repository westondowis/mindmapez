import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createConnector, revokeConnector } from "../connectors/admin.ts";
import { addBranch, addMemory, openTestDb, type TestDb } from "../connectors/test-harness.ts";
import type { GrantInput, PermissionFlags } from "../connectors/types.ts";
import { syncMemoryTags } from "../tags-core.ts";
import { resolveAgentOrSessionUser } from "./auth.ts";
import {
  createApiKey,
  generateApiKey,
  hashApiKey,
  isWellFormedApiKey,
  listApiKeys,
  MAX_ACTIVE_KEYS,
  parseAuthorization,
  revokeApiKey,
  verifyApiKey,
} from "./keys.ts";
import { buildOpenApiDocument } from "./openapi.ts";
import { handleApiKeyItem, handleApiKeysCollection } from "./settings.ts";
import { answerPublicV1, handleV1, type PipelineInput, type PipelineResult, type V1Deps } from "./v1.ts";

const ALICE = "alice-user";
const BOB = "bob-user";
const BASE = "https://mindmeld.test";

let db: TestDb;
/** Session cookie stand-in: `x-test-session: <userId>`. */
const sessionFrom = async (request: Request) => request.headers.get("x-test-session");

/** A permission set with only the named flags on. */
function flags(on: Partial<PermissionFlags>): PermissionFlags {
  return { read: false, search: false, write_review: false, write_direct: false, execute: false, ...on };
}

/** A whole-brain grant (the root of the tree) with the given flags. */
function wholeBrain(on: Partial<PermissionFlags>): GrantInput {
  return { scopeKind: "root", scopeRef: null, permissions: flags(on) };
}

/** An agent connector holding `grants`. Every REST key belongs to one of these. */
async function agentConnector(userId: string, name: string, grants: GrantInput[]): Promise<string> {
  const connector = await createConnector(db.transaction, userId, { displayName: name, grants });
  if (!connector.ok) throw new Error(connector.error);
  return connector.connectorId;
}

/** A REST key bound to a fresh agent connector. */
async function agentKey(userId: string, name: string, scopes: ("brain:read" | "brain:write")[], grants: GrantInput[]) {
  const connectorId = await agentConnector(userId, name, grants);
  const key = await createApiKey(db.sql, userId, { name, scopes, connectorId });
  return { id: key.id, key: key.key, connectorId };
}

/**
 * The memory pipeline's persistence steps (insert, tag sync, pinned-branch link) without the LLM
 * organizer, which needs network access. Production wires createMemoryForUser instead.
 */
async function testPipeline(sql: TestDb["sql"], userId: string, input: PipelineInput): Promise<PipelineResult> {
  const id = crypto.randomUUID();
  const title = input.title?.trim() || input.body.split("\n")[0]!.slice(0, 80);
  const tags = input.tags ?? [];
  await sql`
    insert into memories (id, user_id, title, body, memory_type, tags_json, source_url, source_kind, transcript)
    values (${id}, ${userId}, ${title}, ${input.body}, ${input.memoryType}, ${JSON.stringify(tags)},
            ${input.sourceUrl ?? null}, ${input.sourceKind ?? null}, ${input.transcript ?? null})
  `;
  await syncMemoryTags(sql, userId, id, tags);
  if (input.conceptId) {
    await sql`insert into memory_concepts (user_id, memory_id, concept_id) values (${userId}, ${id}, ${input.conceptId})`;
  }
  return { ok: true, memory: { id } };
}

const extracted: string[] = [];
function deps(overrides: Partial<V1Deps> = {}): V1Deps {
  return {
    sql: db.sql,
    transaction: db.transaction,
    getSessionUserId: sessionFrom,
    createMemory: testPipeline,
    extractLink: async (url) => {
      extracted.push(url);
      if (url.includes("unreachable")) throw new Error("That address is not public.");
      return { url, title: "Fetched page", body: "Fetched article body about zeppelins", sourceKind: "article", transcript: null };
    },
    publicUrl: "https://mindmeld.grok.me",
    ...overrides,
  };
}

function req(method: string, path: string, init: { key?: string; auth?: string; session?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const headers = new Headers(init.headers);
  if (init.key) headers.set("authorization", `Bearer ${init.key}`);
  if (init.auth !== undefined) headers.set("authorization", init.auth);
  if (init.session) headers.set("x-test-session", init.session);
  let body: string | undefined;
  if (init.body !== undefined) {
    body = typeof init.body === "string" ? init.body : JSON.stringify(init.body);
    headers.set("content-type", "application/json");
  }
  return new Request(`${BASE}${path}`, { method, headers, body });
}

async function call(method: string, path: string, init: Parameters<typeof req>[2] = {}, d = deps()) {
  const res = await handleV1(req(method, path, init), d);
  const text = await res.text();
  return { res, status: res.status, body: text ? (JSON.parse(text) as Record<string, any>) : null };
}

async function addUser(id: string) {
  await db.sql`insert into "user" (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@example.test`}, true)`;
}

before(async () => {
  db = await openTestDb();
  await db.migrate();
  await addUser(ALICE);
  await addUser(BOB);
});
after(async () => {
  await db.pg.close();
});

describe("token format", () => {
  test("generate -> mm_live_ + 43 base64url chars, display prefix, unique", () => {
    const a = generateApiKey();
    const b = generateApiKey();
    assert.match(a.key, /^mm_live_[A-Za-z0-9_-]{43}$/);
    assert.equal(a.prefix, a.key.slice(0, 14));
    assert.notEqual(a.key, b.key);
    assert.ok(isWellFormedApiKey(a.key));
  });
  test("hash is sha256 hex and deterministic", () => {
    const { key } = generateApiKey();
    assert.match(hashApiKey(key), /^[0-9a-f]{64}$/);
    assert.equal(hashApiKey(key), hashApiKey(key));
    assert.equal(hashApiKey("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
  test("parseAuthorization classifies headers", () => {
    const { key } = generateApiKey();
    assert.deepEqual(parseAuthorization(null), { kind: "none" });
    assert.deepEqual(parseAuthorization(""), { kind: "none" });
    assert.deepEqual(parseAuthorization(`Bearer ${key}`), { kind: "api_key", key });
    assert.deepEqual(parseAuthorization(`bearer   ${key}  `), { kind: "api_key", key });
    assert.equal(parseAuthorization(`Basic ${key}`).kind, "malformed");
    assert.equal(parseAuthorization("Bearer mm_live_short").kind, "malformed");
    assert.equal(parseAuthorization(`Bearer mm_${key.slice(8)}`).kind, "malformed");
    assert.equal(parseAuthorization(`Bearer ${key}x`).kind, "malformed");
    assert.equal(parseAuthorization(`Bearer ${key} extra`).kind, "malformed");
  });
});

describe("migration 0021_api_keys", () => {
  test("applied, unique digest index, scope and FK constraints", async () => {
    const applied = await db.sql<{ name: string }>`select name from _migrations where name = '0021_api_keys.sql'`;
    assert.equal(applied.length, 1);
    const idx = await db.sql<{ indexdef: string }>`select indexdef from pg_indexes where tablename = 'api_keys' and indexname = 'api_keys_key_hash_idx'`;
    assert.match(idx[0]!.indexdef, /UNIQUE INDEX/);
    await assert.rejects(
      db.sql`insert into api_keys (id, user_id, name, key_prefix, key_hash, scopes) values ('x1', ${ALICE}, 'n', 'p', ${"0".repeat(64)}, array['admin'])`,
    );
    await assert.rejects(
      db.sql`insert into api_keys (id, user_id, name, key_prefix, key_hash) values ('x2', 'no-such-user', 'n', 'p', ${"1".repeat(64)})`,
    );
    const cols = await db.sql<{ column_default: string | null }>`
      select column_default from information_schema.columns where table_name = 'api_keys' and column_name = 'scopes'`;
    assert.match(cols[0]!.column_default ?? "", /brain:read.*brain:write/);
  });
  test("deleting the user cascades to their keys", async () => {
    await addUser("doomed-user");
    await agentKey("doomed-user", "temp", ["brain:read"], [wholeBrain({ read: true, search: true })]);
    await db.sql`delete from "user" where id = 'doomed-user'`;
    const left = await db.sql<{ n: number }>`select count(*)::int as n from api_keys where user_id = 'doomed-user'`;
    assert.equal(left[0]!.n, 0);
  });
});

describe("key store + resolveAgentOrSessionUser", () => {
  test("valid key resolves its owner with its scopes and connector, and stamps last_used_at", async () => {
    const created = await agentKey(ALICE, "agent", ["brain:read", "brain:write"], [wholeBrain({ read: true, search: true, write_direct: true })]);
    const before = await db.sql<{ last_used_at: unknown; key_hash: string }>`select last_used_at, key_hash from api_keys where id = ${created.id}`;
    assert.equal(before[0]!.last_used_at, null);
    assert.equal(before[0]!.key_hash, hashApiKey(created.key));
    const who = await resolveAgentOrSessionUser(req("GET", "/api/v1/branches", { key: created.key }), deps());
    assert.equal(who?.userId, ALICE);
    assert.equal(who?.via, "api_key");
    assert.deepEqual(who?.scopes, ["brain:read", "brain:write"]);
    assert.equal(who?.keyId, created.id);
    assert.equal(who?.connector?.connectorId, created.connectorId);
    assert.equal(who?.connector?.userId, ALICE);
    assert.equal(who?.connector?.displayName, "agent");
    const afterRow = await db.sql<{ last_used_at: unknown }>`select last_used_at from api_keys where id = ${created.id}`;
    assert.ok(afterRow[0]!.last_used_at, "last_used_at set on first use");
  });
  test("unknown, malformed and revoked keys resolve to null; Bearer never falls back to the session", async () => {
    const created = await agentKey(ALICE, "soon revoked", ["brain:read"], [wholeBrain({ read: true, search: true })]);
    const unknown = generateApiKey().key;
    assert.equal(await resolveAgentOrSessionUser(req("GET", "/", { key: unknown, session: ALICE }), deps()), null);
    assert.equal(await resolveAgentOrSessionUser(req("GET", "/", { auth: "Bearer nope", session: ALICE }), deps()), null);
    assert.ok(await verifyApiKey(db.sql, created.key));
    await revokeApiKey(db.sql, ALICE, created.id);
    assert.equal(await verifyApiKey(db.sql, created.key), null);
    assert.equal(await resolveAgentOrSessionUser(req("GET", "/", { key: created.key, session: ALICE }), deps()), null);
  });
  test("no Authorization header -> session user with every scope", async () => {
    assert.deepEqual(await resolveAgentOrSessionUser(req("GET", "/", { session: BOB }), deps()), {
      userId: BOB,
      via: "session",
      scopes: ["brain:read", "brain:write"],
    });
    assert.equal(await resolveAgentOrSessionUser(req("GET", "/"), deps()), null);
  });
  test("revoke is owner-only and listing never exposes the digest", async () => {
    const created = await agentKey(ALICE, "mine", ["brain:read"], [wholeBrain({ read: true, search: true })]);
    assert.equal(await revokeApiKey(db.sql, BOB, created.id), null);
    const list = await listApiKeys(db.sql, ALICE);
    const row = list.find((k) => k.id === created.id)!;
    assert.equal(row.revokedAt, null);
    assert.equal(row.connectorId, created.connectorId);
    assert.deepEqual(Object.keys(row).sort(), ["connectorId", "createdAt", "id", "lastUsedAt", "name", "prefix", "revokedAt", "scopes"]);
    assert.ok(!JSON.stringify(list).includes(hashApiKey(created.key)));
    assert.ok(!JSON.stringify(list).includes(created.key));
  });
});

describe("/api/settings/api-keys", () => {
  const sdeps = () => ({ sql: db.sql, getSessionUserId: sessionFrom });
  const settings = async (method: string, path: string, init: Parameters<typeof req>[2] = {}) => {
    const r = req(method, path, init);
    const res = path === "/api/settings/api-keys" ? await handleApiKeysCollection(r, sdeps()) : await handleApiKeyItem(r, sdeps(), decodeURIComponent(path.split("/").pop()!));
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  let bobConnector: string;
  before(async () => {
    bobConnector = await agentConnector(BOB, "Bob agent", [wholeBrain({ read: true, search: true, write_direct: true })]);
  });

  test("create returns the plaintext once; list shows prefix only; delete revokes", async () => {
    const created = await settings("POST", "/api/settings/api-keys", { session: BOB, body: { name: "Bob bot", connectorId: bobConnector } });
    assert.equal(created.status, 201);
    assert.deepEqual(Object.keys(created.body).sort(), ["connectorId", "createdAt", "id", "key", "name", "prefix", "scopes"]);
    assert.equal(created.body.connectorId, bobConnector);
    assert.match(created.body.key, /^mm_live_/);
    assert.deepEqual(created.body.scopes, ["brain:read", "brain:write"]);
    const listed = await settings("GET", "/api/settings/api-keys", { session: BOB });
    assert.equal(listed.status, 200);
    assert.ok(listed.body.keys.some((k: { id: string; prefix: string }) => k.id === created.body.id && created.body.key.startsWith(k.prefix)));
    assert.ok(!JSON.stringify(listed.body).includes(created.body.key));

    assert.equal((await settings("DELETE", `/api/settings/api-keys/${created.body.id}`, { session: ALICE })).status, 404);
    const del = await settings("DELETE", `/api/settings/api-keys/${created.body.id}`, { session: BOB });
    assert.equal(del.status, 200);
    assert.ok(del.body.key.revokedAt);
    assert.equal((await call("GET", "/api/v1/branches", { key: created.body.key })).status, 401);
  });
  test("read-only scope, validation, auth and key-holder refusal", async () => {
    const ro = await settings("POST", "/api/settings/api-keys", { session: BOB, body: { name: "reader", connectorId: bobConnector, scopes: ["brain:read"] } });
    assert.deepEqual(ro.body.scopes, ["brain:read"]);
    assert.equal((await settings("POST", "/api/settings/api-keys", { session: BOB, body: { name: "", connectorId: bobConnector } })).status, 422);
    assert.equal((await settings("POST", "/api/settings/api-keys", { session: BOB, body: { name: "x", connectorId: bobConnector, scopes: ["root"] } })).status, 422);
    assert.equal((await settings("POST", "/api/settings/api-keys", { session: BOB, body: { name: "no agent" } })).status, 422);
    assert.equal((await settings("POST", "/api/settings/api-keys", { session: BOB, body: "{oops" })).status, 422);
    assert.equal((await settings("GET", "/api/settings/api-keys")).status, 401);
    const viaKey = await settings("GET", "/api/settings/api-keys", { key: ro.body.key, session: BOB });
    assert.equal(viaKey.status, 401);
    assert.equal(viaKey.body.error.code, "unauthorized");
    const crossSite = await settings("POST", "/api/settings/api-keys", {
      session: BOB,
      body: { name: "csrf", connectorId: bobConnector },
      headers: { "sec-fetch-site": "same-site" },
    });
    assert.equal(crossSite.status, 403);
    // A session with no user row owns no connector, so the ownership check refuses the bind before any key is written.
    const noUserRow = await settings("POST", "/api/settings/api-keys", { session: "dev-user", body: { name: "dev", connectorId: bobConnector } });
    assert.equal(noUserRow.status, 422);
    assert.equal(noUserRow.body.error.code, "invalid_request");
  });
  test("a key can only be bound to the caller's own active agent", async () => {
    const aliceAgent = await agentConnector(ALICE, "Alice agent", [wholeBrain({ read: true, search: true })]);
    const foreign = await settings("POST", "/api/settings/api-keys", { session: BOB, body: { name: "stolen", connectorId: aliceAgent } });
    assert.equal(foreign.status, 422);
    assert.equal(foreign.body.error.code, "invalid_request");
    const gone = await agentConnector(BOB, "Retired agent", [wholeBrain({ read: true, search: true })]);
    await revokeConnector(db.transaction, BOB, gone);
    const retired = await settings("POST", "/api/settings/api-keys", { session: BOB, body: { name: "retired", connectorId: gone } });
    assert.equal(retired.status, 422);
  });
  test("active key cap", async () => {
    await addUser("cap-user");
    const capAgent = await agentConnector("cap-user", "cap agent", [wholeBrain({ read: true, search: true })]);
    for (let i = 0; i < MAX_ACTIVE_KEYS; i += 1) await createApiKey(db.sql, "cap-user", { name: `k${i}`, scopes: ["brain:read"], connectorId: capAgent });
    const over = await settings("POST", "/api/settings/api-keys", { session: "cap-user", body: { name: "one too many", connectorId: capAgent } });
    assert.equal(over.status, 409);
    assert.equal(over.body.error.code, "key_limit");
  });
});

describe("/api/v1", () => {
  let rw: string;
  let ro: string;
  let bobKey: string;
  let aliceBranch: string;
  let aliceChild: string;
  let bobBranch: string;

  before(async () => {
    // Each agent is one connector with its own grants. The whole-brain agents here hold a root grant.
    rw = (await agentKey(ALICE, "rw", ["brain:read", "brain:write"], [wholeBrain({ read: true, search: true, write_direct: true })])).key;
    ro = (await agentKey(ALICE, "ro", ["brain:read"], [wholeBrain({ read: true, search: true })])).key;
    bobKey = (await agentKey(BOB, "bob", ["brain:read", "brain:write"], [wholeBrain({ read: true, search: true, write_direct: true })])).key;
    aliceBranch = await addBranch(db.sql, ALICE, "Real Estate", { sectorId: "frontal" });
    aliceChild = await addBranch(db.sql, ALICE, "Wholesaling", { parentId: aliceBranch, sectorId: "frontal" });
    bobBranch = await addBranch(db.sql, BOB, "Bob secrets", { sectorId: "temporal" });
    // addMemory links a memory to a branch without naming its owner; set the owner the way a filed memory has one.
    const cap = await addMemory(db.sql, ALICE, "Cap rate notes", [aliceBranch], { body: "NOI over price" });
    await db.sql`update memories set owner_branch_id = ${aliceBranch} where id = ${cap}`;
    const bobPlan = await addMemory(db.sql, BOB, "Bob zeppelin plan", [bobBranch], { body: "zeppelins are bob's" });
    await db.sql`update memories set owner_branch_id = ${bobBranch} where id = ${bobPlan}`;
  });

  test("401 for missing, malformed, unknown and revoked keys, with the JSON error shape", async () => {
    const missing = await call("GET", "/api/v1/search?q=cap");
    assert.equal(missing.status, 401);
    assert.deepEqual(missing.body, { error: { code: "unauthorized", message: missing.body!.error.message } });
    assert.equal(missing.res.headers.get("www-authenticate"), "Bearer");
    for (const auth of ["Bearer garbage", "Token abc", `Bearer ${generateApiKey().key}`]) {
      const r = await call("GET", "/api/v1/search?q=cap", { auth, session: ALICE });
      assert.equal(r.status, 401, auth);
      assert.equal(r.body!.error.code, "invalid_api_key");
    }
    const tmp = await agentKey(ALICE, "tmp", ["brain:read"], [wholeBrain({ read: true, search: true })]);
    assert.equal((await call("GET", "/api/v1/branches", { key: tmp.key })).status, 200);
    await revokeApiKey(db.sql, ALICE, tmp.id);
    assert.equal((await call("GET", "/api/v1/branches", { key: tmp.key })).status, 401);
  });

  test("read-only key gets 403 insufficient_scope on ingest", async () => {
    const r = await call("POST", "/api/v1/ingest", { key: ro, body: { text: "should not save" } });
    assert.equal(r.status, 403);
    assert.equal(r.body!.error.code, "insufficient_scope");
    const n = await db.sql<{ n: number }>`select count(*)::int as n from memories where body = 'should not save'`;
    assert.equal(n[0]!.n, 0);
  });

  test("ingest then search round-trip, scoped to the key's owner", async () => {
    const ing = await call("POST", "/api/v1/ingest", {
      key: rw,
      body: { text: "Zeppelin financing structure for the Mesa duplex", title: "Zeppelin deal memo", tags: ["zeppelin", "deals"], branchId: aliceBranch },
    });
    assert.equal(ing.status, 201);
    const memory = ing.body!.memory;
    assert.equal(memory.title, "Zeppelin deal memo");
    assert.deepEqual(memory.tags, ["zeppelin", "deals"]);
    assert.deepEqual(memory.branchIds, [aliceBranch]);
    assert.equal(memory.memoryType, "text");
    assert.equal(ing.res.headers.get("access-control-allow-origin"), "*");

    const found = await call("GET", "/api/v1/search?q=zeppelin&limit=5", { key: ro });
    assert.equal(found.status, 200);
    assert.equal(found.body!.limit, 5);
    assert.equal(found.body!.results[0].id, memory.id);
    assert.equal(found.body!.results[0].tier, 1);
    assert.ok(!found.body!.results.some((m: { title: string }) => m.title.startsWith("Bob")), "never another user's memories");

    const bobView = await call("GET", "/api/v1/search?q=zeppelin", { key: bobKey });
    assert.deepEqual(bobView.body!.results.map((m: { title: string }) => m.title), ["Bob zeppelin plan"]);
  });

  test("ingest variants: content alias, url-only fetch, url+text, validation, foreign branch", async () => {
    const viaContent = await call("POST", "/api/v1/ingest", { key: rw, body: { content: "Content alias note", memoryType: "thought" } });
    assert.equal(viaContent.status, 201);
    assert.equal(viaContent.body!.memory.memoryType, "thought");

    const urlOnly = await call("POST", "/api/v1/ingest", { key: rw, body: { url: "https://example.com/zeppelins" } });
    assert.equal(urlOnly.status, 201);
    assert.equal(urlOnly.body!.memory.title, "Fetched page");
    assert.equal(urlOnly.body!.memory.sourceUrl, "https://example.com/zeppelins");
    assert.equal(urlOnly.body!.memory.memoryType, "link");

    const urlText = await call("POST", "/api/v1/ingest", { key: rw, body: { url: "https://example.com/no-fetch", text: "My own words" } });
    assert.equal(urlText.status, 201);
    assert.ok(!extracted.includes("https://example.com/no-fetch"), "text present -> no fetch");

    const unreachable = await call("POST", "/api/v1/ingest", { key: rw, body: { url: "https://unreachable.example/x" } });
    assert.equal(unreachable.status, 422);

    for (const body of [{}, { text: "   " }, { text: "a", content: "b" }, { text: "x", extra: 1 }, { url: "ftp://x" }, { text: "x", tags: [""] }]) {
      const r = await call("POST", "/api/v1/ingest", { key: rw, body });
      assert.equal(r.status, 422, JSON.stringify(body));
      assert.equal(r.body!.error.code, "invalid_request");
    }
    assert.equal((await call("POST", "/api/v1/ingest", { key: rw, body: "not json" })).status, 422);
    const foreignWrite = await call("POST", "/api/v1/ingest", { key: rw, body: { text: "x", branchId: bobBranch } });
    assert.equal(foreignWrite.status, 403);
    assert.equal(foreignWrite.body!.error.code, "outside_grant");
    const big = await call("POST", "/api/v1/ingest", { key: rw, body: { text: "x".repeat(1_000_001) } });
    assert.equal(big.status, 413);
  });

  test("pipeline failures map to plan_limit / server_error", async () => {
    const limited = deps({ createMemory: async () => ({ ok: false, error: "Free plan limit reached. Upgrade to Pro for unlimited memories." }) });
    const r = await call("POST", "/api/v1/ingest", { key: rw, body: { text: "over the cap" } }, limited);
    assert.equal(r.status, 403);
    assert.equal(r.body!.error.code, "plan_limit");
    const broken = deps({ createMemory: async () => ({ ok: false, error: "relation memories does not exist" }) });
    const original = console.error;
    console.error = () => {};
    try {
      const b = await call("POST", "/api/v1/ingest", { key: rw, body: { text: "boom" } }, broken);
      assert.equal(b.status, 500);
      assert.equal(b.body!.error.message, "Could not save the memory.");
    } finally {
      console.error = original;
    }
  });

  test("search validation and limit clamp", async () => {
    assert.equal((await call("GET", "/api/v1/search", { key: ro })).status, 422);
    assert.equal((await call("GET", "/api/v1/search?q=x&limit=abc", { key: ro })).status, 422);
    assert.equal((await call("GET", "/api/v1/search?q=x&deep=maybe", { key: ro })).status, 422);
    assert.equal((await call("GET", "/api/v1/search?q=cap&limit=5000", { key: ro })).body!.limit, 100);
    assert.equal((await call("GET", "/api/v1/search?q=cap&limit=0", { key: ro })).body!.limit, 1);
    assert.equal((await call("GET", "/api/v1/search?q=cap", { key: ro })).body!.limit, 20);
    const deep = await call("GET", "/api/v1/search?q=price&deep=true", { key: ro });
    assert.ok(deep.body!.results.some((m: { title: string }) => m.title === "Cap rate notes"));
  });

  test("branches list and detail are owner-scoped", async () => {
    const list = await call("GET", "/api/v1/branches", { key: ro });
    assert.equal(list.status, 200);
    const names = list.body!.branches.map((b: { name: string }) => b.name);
    assert.ok(names.includes("Real Estate") && names.includes("Wholesaling"));
    assert.ok(!names.includes("Bob secrets"));
    const re = list.body!.branches.find((b: { id: string }) => b.id === aliceBranch);
    assert.equal(re.sectorId, "frontal");
    assert.ok(re.memoryCount >= 2);

    const detail = await call("GET", `/api/v1/branches/${aliceBranch}`, { key: ro });
    assert.equal(detail.status, 200);
    assert.equal(detail.body!.branch.name, "Real Estate");
    assert.deepEqual(detail.body!.children.map((c: { id: string }) => c.id), [aliceChild]);
    const titles = detail.body!.memories.map((m: { title: string }) => m.title);
    assert.ok(titles.includes("Cap rate notes") && titles.includes("Zeppelin deal memo"));
    assert.equal((await call("GET", `/api/v1/branches/${aliceBranch}?limit=1`, { key: ro })).body!.memories.length, 1);

    // Another user's branch and a missing branch give the same answer, so the response reveals nothing.
    const foreign = await call("GET", `/api/v1/branches/${bobBranch}`, { key: ro });
    assert.equal(foreign.status, 403);
    assert.equal(foreign.body!.error.code, "outside_grant");
    const missingBranch = await call("GET", "/api/v1/branches/does-not-exist", { key: ro });
    assert.equal(missingBranch.status, 403);
    assert.equal(missingBranch.body!.error.code, "outside_grant");
  });

  test("session callers work same-origin, are refused cross-site", async () => {
    assert.equal((await call("GET", "/api/v1/branches", { session: ALICE, headers: { "sec-fetch-site": "same-origin" } })).status, 200);
    const cross = await call("GET", "/api/v1/branches", { session: ALICE, headers: { "sec-fetch-site": "cross-site" } });
    assert.equal(cross.status, 403);
    assert.equal((await call("GET", "/api/v1/branches", { key: ro, headers: { "sec-fetch-site": "cross-site" } })).status, 200);
  });

  test("CORS preflight, 404 and 405", async () => {
    const pre = await handleV1(req("OPTIONS", "/api/v1/ingest", { headers: { origin: "https://chat.openai.com" } }), deps());
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get("access-control-allow-origin"), "*");
    assert.match(pre.headers.get("access-control-allow-headers")!, /Authorization/);
    assert.equal(pre.headers.get("access-control-allow-credentials"), null);
    const nf = await call("GET", "/api/v1/nope", { key: ro });
    assert.equal(nf.status, 404);
    const wrong = await call("GET", "/api/v1/ingest", { key: rw });
    assert.equal(wrong.status, 405);
    assert.equal(wrong.res.headers.get("allow"), "POST, OPTIONS");
  });

  test("unexpected errors answer a generic 500 without internals", async () => {
    const failing = deps({
      sql: Object.assign(async () => { throw new Error("secret connection detail"); }, {
        query: async () => { throw new Error("secret connection detail"); },
      }) as unknown as V1Deps["sql"],
    });
    const original = console.error;
    console.error = () => {};
    try {
      const r = await call("GET", "/api/v1/branches", { session: ALICE }, failing);
      assert.equal(r.status, 500);
      assert.ok(!JSON.stringify(r.body).includes("secret"));
    } finally {
      console.error = original;
    }
  });
});

describe("/api/v1/openapi.json", () => {
  test("preflight, spec and unknown paths are answered without database or identity", async () => {
    assert.equal(answerPublicV1(req("OPTIONS", "/api/v1/search"), "https://mindmeld.grok.me")!.status, 204);
    const spec = answerPublicV1(req("GET", "/api/v1/openapi.json"), "https://mindmeld.grok.me")!;
    assert.equal(spec.status, 200);
    assert.equal(spec.headers.get("access-control-allow-origin"), "*");
    assert.equal(answerPublicV1(req("POST", "/api/v1/openapi.json"), "https://mindmeld.grok.me")!.status, 405);
    assert.equal(answerPublicV1(req("GET", "/api/v1/unknown"), "https://mindmeld.grok.me")!.status, 404);
    assert.equal(answerPublicV1(req("GET", "/api/v1/search?q=x"), "https://mindmeld.grok.me"), null);
    assert.equal(answerPublicV1(req("POST", "/api/v1/ingest"), "https://mindmeld.grok.me"), null);
  });
  test("public OpenAPI 3.1 document importable by GPT Actions", async () => {
    const r = await call("GET", "/api/v1/openapi.json");
    assert.equal(r.status, 200);
    const doc = r.body!;
    assert.equal(doc.openapi, "3.1.0");
    assert.deepEqual(doc.servers, [{ url: "https://mindmeld.grok.me" }]);
    assert.deepEqual(Object.keys(doc.paths).sort(), ["/api/v1/branches", "/api/v1/branches/{branchId}", "/api/v1/ingest", "/api/v1/search"]);
    assert.deepEqual(doc.components.securitySchemes.bearerAuth, {
      type: "http",
      scheme: "bearer",
      bearerFormat: "mm_live",
      description: doc.components.securitySchemes.bearerAuth.description,
    });
    const ops: string[] = [];
    for (const item of Object.values(doc.paths) as Record<string, any>[]) {
      for (const op of Object.values(item)) {
        ops.push(op.operationId);
        assert.ok(op.description.length <= 300, `${op.operationId} description within the Actions cap`);
        assert.ok(op.responses["401"], `${op.operationId} documents 401`);
      }
    }
    assert.deepEqual(ops.sort(), ["getBranch", "ingestMemory", "listBranches", "searchMemories"]);
    assert.equal(new Set(ops).size, ops.length);
  });
  test("every $ref resolves inside the document", () => {
    const doc = buildOpenApiDocument();
    const refs: string[] = [];
    const walk = (v: unknown) => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === "object") {
        for (const [k, child] of Object.entries(v)) {
          if (k === "$ref" && typeof child === "string") refs.push(child);
          else walk(child);
        }
      }
    };
    walk(doc);
    assert.ok(refs.length > 10);
    for (const r of refs) {
      const target = r.replace(/^#\//, "").split("/").reduce<any>((node, part) => node?.[part], doc);
      assert.ok(target, `unresolved ${r}`);
    }
  });
});
