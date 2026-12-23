import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createConnector, revokeConnector } from "./admin.ts";
import { testConnectorFor, type CapabilityCheck } from "./test-connection.ts";
import { addBranch, openTestDb, type TestDb } from "./test-harness.ts";
import { PERMISSIONS, type PermissionFlags } from "./types.ts";

const flags = (...on: string[]): PermissionFlags =>
  Object.fromEntries(PERMISSIONS.map((p) => [p, on.includes(p)])) as PermissionFlags;
const statusOf = (checks: CapabilityCheck[], id: CapabilityCheck["id"]) => checks.find((c) => c.id === id)?.status;

describe("Test connection", () => {
  let db: TestDb;
  const owner = "user-test-owner";
  const stranger = "user-test-stranger";
  let full = "";
  let narrow = "";
  const deps = () => ({ sql: db.sql, transaction: db.transaction });

  before(async () => {
    db = await openTestDb();
    await db.migrate();
    await db.sql`insert into user_settings (user_id) values (${owner}), (${stranger})`;
    await addBranch(db.sql, owner, "Work", { id: "branch-work" });
    const everything = await createConnector(db.transaction, owner, {
      displayName: "Full agent",
      grants: [{ scopeKind: "root", scopeRef: null, permissions: flags("read", "search", "write_review", "write_direct", "execute") }],
    });
    const scoped = await createConnector(db.transaction, owner, {
      displayName: "Narrow agent",
      grants: [{ scopeKind: "branch", scopeRef: "branch-work", permissions: flags("read", "search") }],
    });
    if (!everything.ok || !scoped.ok) throw new Error("setup failed");
    full = everything.connectorId;
    narrow = scoped.connectorId;
  });
  after(async () => {
    await db.pg.close();
  });

  test("a whole-brain agent passes every capability it was granted", async () => {
    const res = await testConnectorFor(deps(), owner, full);
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(statusOf(res.checks, "tree"), "passed");
    assert.equal(statusOf(res.checks, "read"), "passed");
    assert.equal(statusOf(res.checks, "search"), "passed");
    assert.equal(statusOf(res.checks, "write_direct"), "passed");
    assert.equal(statusOf(res.checks, "write_review"), "passed");
    assert.equal(statusOf(res.checks, "execute"), "untested");
  });

  test("the test writes leave nothing behind", async () => {
    const memories = await db.sql<{ n: number }>`select count(*)::int as n from memories where user_id = ${owner}`;
    const reviews = await db.sql<{ n: number }>`select count(*)::int as n from pending_reviews where user_id = ${owner}`;
    assert.equal(Number(memories[0]?.n), 0);
    assert.equal(Number(reviews[0]?.n), 0);
  });

  test("a scoped agent is only checked on what it was granted", async () => {
    const res = await testConnectorFor(deps(), owner, narrow);
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(statusOf(res.checks, "read"), "passed");
    assert.equal(statusOf(res.checks, "search"), "passed");
    assert.equal(statusOf(res.checks, "write_direct"), "not_granted");
    assert.equal(statusOf(res.checks, "write_review"), "not_granted");
    assert.equal(statusOf(res.checks, "execute"), "not_granted");
  });

  test("another user cannot test a connector they do not own", async () => {
    const res = await testConnectorFor(deps(), stranger, full);
    assert.deepEqual(res, { ok: false, error: "Connector not found or already revoked." });
  });

  test("a revoked connector cannot be tested", async () => {
    const revoked = await revokeConnector(db.transaction, owner, narrow);
    assert.equal(revoked.ok, true);
    const res = await testConnectorFor(deps(), owner, narrow);
    assert.equal(res.ok, false);
  });
});
