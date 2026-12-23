/**
 * An agent key reaches only the branches its connector is granted. This file proves it on every
 * /api/v1 route: a key granted one sub-branch sees no sibling, no parent, no other user's branch,
 * and no memory owned outside its subtree, and a missing branch answers exactly like a forbidden one.
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createConnector, revokeConnector } from "../connectors/admin.ts";
import { addBranch, addMemory, openTestDb, type TestDb } from "../connectors/test-harness.ts";
import type { PermissionFlags } from "../connectors/types.ts";
import { createApiKey, generateApiKey, hashApiKey } from "./keys.ts";
import { handleV1, type PipelineInput, type V1Deps } from "./v1.ts";

const ALICE = "grant-alice";
const BOB = "grant-bob";
const BASE = "https://mindmeld.test";

let db: TestDb;

function flags(on: Partial<PermissionFlags>): PermissionFlags {
  return { read: false, search: false, write_review: false, write_direct: false, execute: false, ...on };
}

function req(method: string, path: string, init: { key?: string; session?: string; body?: unknown } = {}) {
  const headers = new Headers();
  if (init.key) headers.set("authorization", `Bearer ${init.key}`);
  if (init.session) headers.set("x-test-session", init.session);
  let body: string | undefined;
  if (init.body !== undefined) {
    body = JSON.stringify(init.body);
    headers.set("content-type", "application/json");
  }
  return new Request(`${BASE}${path}`, { method, headers, body });
}

function deps(): V1Deps {
  return {
    sql: db.sql,
    transaction: db.transaction,
    getSessionUserId: async (request) => request.headers.get("x-test-session"),
    createMemory: async (sql, userId, input: PipelineInput) => {
      const id = crypto.randomUUID();
      const title = input.title?.trim() || input.body.slice(0, 80);
      await sql`
        insert into memories (id, user_id, title, body, memory_type, tags_json)
        values (${id}, ${userId}, ${title}, ${input.body}, ${input.memoryType}, ${JSON.stringify(input.tags ?? [])})
      `;
      if (input.conceptId) {
        await sql`insert into memory_concepts (user_id, memory_id, concept_id) values (${userId}, ${id}, ${input.conceptId})`;
      }
      return { ok: true, memory: { id } };
    },
    extractLink: async () => {
      throw new Error("link extraction is not used in these tests");
    },
    publicUrl: BASE,
  };
}

async function call(method: string, path: string, init: { key?: string; session?: string; body?: unknown } = {}) {
  const res = await handleV1(req(method, path, init), deps());
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Record<string, any>) : null };
}

/** A memory filed under one branch: the owner the MCP and REST writes record. */
async function ownedMemory(userId: string, title: string, branchId: string, body?: string) {
  const id = await addMemory(db.sql, userId, title, [branchId], { body });
  await db.sql`update memories set owner_branch_id = ${branchId} where id = ${id}`;
  return id;
}

const titlesOf = (list: { title: string }[] | undefined) => (list ?? []).map((m) => m.title);

let realEstate: string;
let wholesale: string;
let leads: string;
let flips: string;
let personal: string;
let bobBranch: string;
let agentKey: string;
let agentConnectorId: string;

before(async () => {
  db = await openTestDb();
  await db.migrate();
  for (const id of [ALICE, BOB]) {
    await db.sql`insert into "user" (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@example.test`}, true)`;
  }

  // Alice's tree: Real Estate > Wholesaling > Lead lists, and Real Estate > Fix and flip. Personal sits beside Real Estate.
  realEstate = await addBranch(db.sql, ALICE, "Real Estate", { sectorId: "frontal" });
  wholesale = await addBranch(db.sql, ALICE, "Wholesaling", { parentId: realEstate, sectorId: "frontal" });
  leads = await addBranch(db.sql, ALICE, "Lead lists", { parentId: wholesale, sectorId: "frontal" });
  flips = await addBranch(db.sql, ALICE, "Fix and flip", { parentId: realEstate, sectorId: "frontal" });
  personal = await addBranch(db.sql, ALICE, "Personal", { sectorId: "frontal" });
  bobBranch = await addBranch(db.sql, BOB, "Bob zeppelins", { sectorId: "temporal" });

  await ownedMemory(ALICE, "Parent note about the portfolio", realEstate);
  await ownedMemory(ALICE, "Wholesale comp sheet", wholesale);
  await ownedMemory(ALICE, "Lead list tips", leads);
  await ownedMemory(ALICE, "Flip budget spreadsheet", flips);
  await ownedMemory(ALICE, "Personal budget", personal);
  await ownedMemory(BOB, "Bob zeppelin plan", bobBranch);
  // One memory owned by Wholesaling and also filed under Real Estate. The agent must not learn of the parent.
  const shared = await addMemory(db.sql, ALICE, "Shared wholesale and portfolio memo", [wholesale, realEstate]);
  await db.sql`update memories set owner_branch_id = ${wholesale} where id = ${shared}`;

  // The agent: one connector granted the Wholesaling subtree, with read, search and direct writes.
  const connector = await createConnector(db.transaction, ALICE, {
    displayName: "Wholesaling agent",
    grants: [
      {
        scopeKind: "branch",
        scopeRef: wholesale,
        permissions: flags({ read: true, search: true, write_direct: true }),
      },
    ],
  });
  if (!connector.ok) throw new Error(connector.error);
  agentConnectorId = connector.connectorId;
  const key = await createApiKey(db.sql, ALICE, {
    name: "wholesaling key",
    scopes: ["brain:read", "brain:write"],
    connectorId: agentConnectorId,
  });
  agentKey = key.key;
});

after(async () => {
  await db.pg.close();
});

describe("agent reads stay inside the granted subtree", () => {
  test("GET /branches lists only the granted branch and its descendants", async () => {
    const list = await call("GET", "/api/v1/branches", { key: agentKey });
    assert.equal(list.status, 200);
    const names = list.body!.branches.map((b: { name: string }) => b.name).sort();
    assert.deepEqual(names, ["Lead lists", "Wholesaling"]);
  });

  test("GET /branches/:id answers for a granted branch with its children and owned memories only", async () => {
    const detail = await call("GET", `/api/v1/branches/${wholesale}`, { key: agentKey });
    assert.equal(detail.status, 200);
    assert.equal(detail.body!.branch.name, "Wholesaling");
    assert.deepEqual(detail.body!.children.map((c: { name: string }) => c.name), ["Lead lists"]);
    const titles = titlesOf(detail.body!.memories);
    assert.ok(titles.includes("Wholesale comp sheet"));
    assert.ok(titles.includes("Shared wholesale and portfolio memo"));
    assert.ok(!titles.includes("Parent note about the portfolio"));
    assert.ok(!titles.includes("Flip budget spreadsheet"));
  });

  test("a granted descendant is readable", async () => {
    const leaf = await call("GET", `/api/v1/branches/${leads}`, { key: agentKey });
    assert.equal(leaf.status, 200);
    assert.deepEqual(titlesOf(leaf.body!.memories), ["Lead list tips"]);
  });

  test("the parent, a sibling, another user's branch and a missing branch all get the same 403", async () => {
    const parent = await call("GET", `/api/v1/branches/${realEstate}`, { key: agentKey });
    const sibling = await call("GET", `/api/v1/branches/${flips}`, { key: agentKey });
    const other = await call("GET", `/api/v1/branches/${bobBranch}`, { key: agentKey });
    const missing = await call("GET", "/api/v1/branches/no-such-branch", { key: agentKey });
    for (const r of [parent, sibling, other, missing]) {
      assert.equal(r.status, 403);
      assert.equal(r.body!.error.code, "outside_grant");
    }
    assert.deepEqual(parent.body, sibling.body);
    assert.deepEqual(parent.body, other.body);
    assert.deepEqual(parent.body, missing.body);
  });

  test("search returns only in-scope memories and never names a branch the agent cannot read", async () => {
    const flip = await call("GET", "/api/v1/search?q=flip", { key: agentKey });
    assert.equal(flip.status, 200);
    assert.ok(!titlesOf(flip.body!.results).includes("Flip budget spreadsheet"), "sibling branch memory");

    const zeppelin = await call("GET", "/api/v1/search?q=zeppelin", { key: agentKey });
    assert.ok(!titlesOf(zeppelin.body!.results).includes("Bob zeppelin plan"), "another user's memory");

    const parentOnly = await call("GET", "/api/v1/search?q=portfolio", { key: agentKey });
    const titles = titlesOf(parentOnly.body!.results);
    assert.ok(!titles.includes("Parent note about the portfolio"), "parent branch memory");
    const shared = parentOnly.body!.results.find((m: { title: string }) => m.title === "Shared wholesale and portfolio memo");
    assert.ok(shared, "the shared memo is in scope through its owner");
    assert.deepEqual(shared.branchIds, [wholesale], "the parent branch id is filtered out");

    const leadHits = await call("GET", "/api/v1/search?q=lead", { key: agentKey });
    assert.ok(titlesOf(leadHits.body!.results).includes("Lead list tips"), "descendant memory is in scope");
  });
});

describe("agent writes land only where the grant allows", () => {
  test("ingest without a branch is refused: the agent has no whole-brain grant", async () => {
    const r = await call("POST", "/api/v1/ingest", { key: agentKey, body: { text: "No branch given" } });
    assert.equal(r.status, 422);
    assert.equal(r.body!.error.code, "invalid_request");
  });

  test("ingest into a sibling, the parent, another user's branch or a missing branch gets 403 and writes nothing", async () => {
    for (const branchId of [flips, realEstate, bobBranch, "no-such-branch"]) {
      const r = await call("POST", "/api/v1/ingest", { key: agentKey, body: { text: `Refused for ${branchId}`, branchId } });
      assert.equal(r.status, 403, branchId);
      assert.equal(r.body!.error.code, "outside_grant", branchId);
      const rows = await db.sql<{ n: number }>`select count(*)::int as n from memories where body = ${`Refused for ${branchId}`}`;
      assert.equal(rows[0]!.n, 0, branchId);
    }
  });

  test("ingest into a granted branch is filed there, owned by it, and visible to the agent", async () => {
    const r = await call("POST", "/api/v1/ingest", {
      key: agentKey,
      body: { title: "Wholesale intake", text: "Seller called about the Elm street lead", branchId: leads },
    });
    assert.equal(r.status, 201);
    assert.deepEqual(r.body!.memory.branchIds, [leads]);
    const owner = await db.sql<{ owner_branch_id: string | null }>`select owner_branch_id from memories where id = ${r.body!.memory.id}`;
    assert.equal(owner[0]!.owner_branch_id, leads, "the agent's memory is owned by the branch it filed under");

    const detail = await call("GET", `/api/v1/branches/${leads}`, { key: agentKey });
    assert.ok(titlesOf(detail.body!.memories).includes("Wholesale intake"));
    const found = await call("GET", "/api/v1/search?q=intake", { key: agentKey });
    assert.ok(titlesOf(found.body!.results).includes("Wholesale intake"));
  });
});

describe("keys that must not work", () => {
  test("a revoked agent connector takes its keys down with it", async () => {
    const connector = await createConnector(db.transaction, ALICE, {
      displayName: "Short-lived agent",
      grants: [{ scopeKind: "root", scopeRef: null, permissions: flags({ read: true, search: true }) }],
    });
    if (!connector.ok) throw new Error(connector.error);
    const key = await createApiKey(db.sql, ALICE, { name: "short", scopes: ["brain:read"], connectorId: connector.connectorId });
    assert.equal((await call("GET", "/api/v1/branches", { key: key.key })).status, 200);
    const revoked = await revokeConnector(db.transaction, ALICE, connector.connectorId);
    assert.ok(revoked.ok);
    const after = await call("GET", "/api/v1/branches", { key: key.key });
    assert.equal(after.status, 401);
    assert.equal(after.body!.error.code, "invalid_api_key");
  });

  test("a legacy key with no connector, revoked by the migration, gets 401 on every route", async () => {
    const legacy = generateApiKey();
    await db.sql`
      insert into api_keys (id, user_id, name, key_prefix, key_hash, scopes, revoked_at)
      values (${crypto.randomUUID()}, ${ALICE}, 'legacy', ${legacy.prefix}, ${hashApiKey(legacy.key)}, ${["brain:read", "brain:write"]}::text[], now())
    `;
    for (const [method, path] of [
      ["GET", "/api/v1/branches"],
      ["GET", "/api/v1/search?q=lead"],
      ["GET", `/api/v1/branches/${wholesale}`],
    ] as const) {
      const r = await call(method, path, { key: legacy.key });
      assert.equal(r.status, 401, path);
      assert.equal(r.body!.error.code, "invalid_api_key", path);
    }
    const write = await call("POST", "/api/v1/ingest", { key: legacy.key, body: { text: "legacy write", branchId: wholesale } });
    assert.equal(write.status, 401);
  });

  test("the schema refuses an active key that has no connector", async () => {
    await assert.rejects(
      db.sql`
        insert into api_keys (id, user_id, name, key_prefix, key_hash, scopes)
        values (${crypto.randomUUID()}, ${ALICE}, 'unbound', 'mm_live_unbound', ${hashApiKey("unbound")}, ${["brain:read"]}::text[])
      `,
    );
  });
});

describe("the owner's session still sees the whole brain, and denials are audited", () => {
  test("owner session lists every branch and reads any of them", async () => {
    const list = await call("GET", "/api/v1/branches", { session: ALICE });
    assert.equal(list.status, 200);
    const names = list.body!.branches.map((b: { name: string }) => b.name);
    for (const name of ["Real Estate", "Wholesaling", "Lead lists", "Fix and flip", "Personal"]) {
      assert.ok(names.includes(name), name);
    }
    assert.ok(!names.includes("Bob zeppelins"), "another user's branch stays out");
    assert.equal((await call("GET", `/api/v1/branches/${realEstate}`, { session: ALICE })).status, 200);
  });

  test("denied agent reads and writes are recorded in the connector audit log", async () => {
    await call("GET", `/api/v1/branches/${realEstate}`, { key: agentKey });
    await call("POST", "/api/v1/ingest", { key: agentKey, body: { text: "audit me", branchId: flips } });
    const rows = await db.sql<{ tool_name: string; status: string }>`
      select tool_name, status from connector_audit_logs
       where user_id = ${ALICE} and connector_id = ${agentConnectorId} and tool_name like 'rest:%'
    `;
    assert.ok(rows.some((r) => r.tool_name === "rest:branch" && r.status === "denied"));
    assert.ok(rows.some((r) => r.tool_name === "rest:ingest" && r.status === "denied"));
    assert.ok(rows.some((r) => r.tool_name === "rest:branches" && r.status === "allowed"));
  });
});
