import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import {
  createConnector,
  listConnectors,
  normalizeGoogleEmail,
  revokeConnector,
  setConnectorGoogleEmail,
} from "./admin.ts";
import { authenticateGoogleConnector } from "./service.ts";
import { openTestDb, type TestDb } from "./test-harness.ts";
import { PERMISSIONS, type PermissionFlags } from "./types.ts";

const flags = (...on: string[]): PermissionFlags =>
  Object.fromEntries(PERMISSIONS.map((p) => [p, on.includes(p)])) as PermissionFlags;

describe("normalizeGoogleEmail", () => {
  test("trims, lower-cases and accepts a plausible address", () => {
    assert.equal(normalizeGoogleEmail("  Agent@Example.COM "), "agent@example.com");
  });

  test("rejects malformed and oversized input", () => {
    assert.equal(normalizeGoogleEmail("no-at-sign"), null);
    assert.equal(normalizeGoogleEmail("a b@c.d"), null);
    assert.equal(normalizeGoogleEmail(`${"a".repeat(250)}@x.co`), null);
  });
});

describe("Google account binding", () => {
  let db: TestDb;
  const owner = "user-google-owner";
  const stranger = "user-google-stranger";
  const root = [{ scopeKind: "root" as const, scopeRef: null, permissions: flags("read") }];
  let gemini = "";
  let spare = "";

  before(async () => {
    db = await openTestDb();
    await db.migrate();
    await db.sql`insert into user_settings (user_id) values (${owner}), (${stranger})`;
  });
  after(async () => {
    await db.pg.close();
  });

  test("the owner binds an address; it is stored lower-case and listed", async () => {
    const created = await createConnector(db.transaction, owner, { displayName: "Gemini Enterprise", grants: root });
    assert.equal(created.ok, true);
    if (!created.ok) return;
    gemini = created.connectorId;
    const set = await setConnectorGoogleEmail(db.transaction, owner, gemini, "Agent@Example.COM");
    assert.deepEqual(set, { ok: true, googleEmail: "agent@example.com" });
    const listed = (await listConnectors(db.sql, owner)).find((c) => c.id === gemini);
    assert.equal(listed?.googleEmail, "agent@example.com");
  });

  test("a verified address resolves to its connector, and an unknown one resolves to nothing", async () => {
    const who = await authenticateGoogleConnector(db.sql, "agent@example.com");
    assert.equal(who?.connectorId, gemini);
    assert.equal(who?.userId, owner);
    assert.equal(await authenticateGoogleConnector(db.sql, "someone@example.com"), null);
  });

  test("one active connector per address", async () => {
    const created = await createConnector(db.transaction, owner, { displayName: "Spare", grants: root });
    assert.equal(created.ok, true);
    if (!created.ok) return;
    spare = created.connectorId;
    const taken = await setConnectorGoogleEmail(db.transaction, owner, spare, "agent@example.com");
    assert.equal(taken.ok, false);
  });

  test("another user cannot bind a connector they do not own", async () => {
    const res = await setConnectorGoogleEmail(db.transaction, stranger, gemini, "intruder@example.com");
    assert.deepEqual(res, { ok: false, error: "Connector not found or already revoked." });
  });

  test("a malformed address is refused", async () => {
    const res = await setConnectorGoogleEmail(db.transaction, owner, spare, "not an email");
    assert.equal(res.ok, false);
  });

  test("revoking the connector stops Google access for its address", async () => {
    const res = await revokeConnector(db.transaction, owner, gemini);
    assert.equal(res.ok, true);
    assert.equal(await authenticateGoogleConnector(db.sql, "agent@example.com"), null);
  });

  test("a revoked connector releases its address for another connector", async () => {
    const res = await setConnectorGoogleEmail(db.transaction, owner, spare, "agent@example.com");
    assert.equal(res.ok, true);
    assert.equal((await authenticateGoogleConnector(db.sql, "agent@example.com"))?.connectorId, spare);
  });

  test("clearing the address removes access", async () => {
    const res = await setConnectorGoogleEmail(db.transaction, owner, spare, null);
    assert.deepEqual(res, { ok: true, googleEmail: null });
    assert.equal(await authenticateGoogleConnector(db.sql, "agent@example.com"), null);
  });
});
