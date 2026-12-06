import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyAuthServerError, redactServerMessage } from "./server-error.ts";

test("an unreachable database is named without the host", () => {
  const err = Object.assign(new Error("connect ECONNREFUSED 10.1.2.3:5432"), { code: "ECONNREFUSED" });
  const out = classifyAuthServerError(err);
  assert.equal(out.code, "DB_UNREACHABLE");
  assert.doesNotMatch(out.message, /10\.1\.2\.3/);
});

test("a missing auth table points at the migrations", () => {
  const err = Object.assign(new Error('relation "user" does not exist'), { code: "42P01" });
  const out = classifyAuthServerError(err);
  assert.equal(out.code, "DB_SCHEMA_MISSING");
  assert.match(out.message, /relation "user" does not exist/);
});

test("rejected database credentials are reported as configuration, not as the user's password", () => {
  const out = classifyAuthServerError(Object.assign(new Error("password authentication failed for user neondb_owner"), { code: "28P01" }));
  assert.equal(out.code, "DB_UNAVAILABLE");
  assert.doesNotMatch(out.message, /neondb_owner/);
});

test("an unreadable stored hash is its own cause", () => {
  assert.equal(classifyAuthServerError(new Error("Invalid password hash")).code, "INVALID_PASSWORD_HASH");
});

test("a wrapped cause is unwrapped", () => {
  const cause = Object.assign(new Error("getaddrinfo ENOTFOUND ep-x.neon.tech"), { code: "ENOTFOUND" });
  assert.equal(classifyAuthServerError(new Error("query failed", { cause })).code, "DB_UNREACHABLE");
});

test("unknown errors keep a redacted, bounded message", () => {
  const out = classifyAuthServerError(new Error(`boom at postgresql://u:p@ep-x.neon.tech/db and ep-x.neon.tech:5432 ${"x".repeat(400)}`));
  assert.equal(out.code, "AUTH_SERVER_ERROR");
  assert.doesNotMatch(out.message, /u:p@|neon\.tech/);
  assert.ok(out.message.length <= 200);
});

test("non-errors never produce an empty message", () => {
  assert.equal(classifyAuthServerError(undefined).message, "Unknown sign-in server error");
  assert.equal(classifyAuthServerError("plain text").message, "plain text");
  assert.equal(redactServerMessage("  "), "");
});
