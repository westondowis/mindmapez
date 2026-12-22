import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { clearGoogleTokenCache, parseClientIds, verifyGoogleAccessToken } from "./google-token.ts";

const CLIENT = "123-abc.apps.googleusercontent.com";
const TOKEN = "ya29.a0AfB_test_token_value";

function tokenInfo(overrides: Record<string, unknown> = {}) {
  return { aud: CLIENT, sub: "1042", email: "Agent@Example.com", email_verified: "true", expires_in: "3599", ...overrides };
}

function fakeTokeninfo(body: unknown, status = 200, calls: string[] = []): typeof fetch {
  return (async (url: string, init?: RequestInit) => {
    calls.push(`${url} ${String(init?.method)}`);
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
}

beforeEach(() => clearGoogleTokenCache());

test("accepts a token issued to an allowed client for a verified account", async () => {
  const identity = await verifyGoogleAccessToken(TOKEN, {
    clientIds: [CLIENT],
    fetchImpl: fakeTokeninfo(tokenInfo()),
    now: () => 1_000_000,
  });
  assert.deepEqual(identity, {
    sub: "1042",
    email: "agent@example.com",
    clientId: CLIENT,
    expiresAt: 1_000_000 + 3599 * 1000,
  });
});

test("refuses everything when no client IDs are configured, without calling Google", async () => {
  const calls: string[] = [];
  const identity = await verifyGoogleAccessToken(TOKEN, { clientIds: [], fetchImpl: fakeTokeninfo(tokenInfo(), 200, calls) });
  assert.equal(identity, null);
  assert.equal(calls.length, 0);
});

test("never sends a non-Google token to Google", async () => {
  const calls: string[] = [];
  const identity = await verifyGoogleAccessToken("mm_not_a_google_token", {
    clientIds: [CLIENT],
    fetchImpl: fakeTokeninfo(tokenInfo(), 200, calls),
  });
  assert.equal(identity, null);
  assert.equal(calls.length, 0);
});

test("refuses a token issued to another OAuth client", async () => {
  const identity = await verifyGoogleAccessToken(TOKEN, {
    clientIds: [CLIENT],
    fetchImpl: fakeTokeninfo(tokenInfo({ aud: "other.apps.googleusercontent.com" })),
  });
  assert.equal(identity, null);
});

test("refuses unverified emails, expired tokens, error responses and network failures", async () => {
  const opts = (fetchImpl: typeof fetch) => ({ clientIds: [CLIENT], fetchImpl });
  assert.equal(await verifyGoogleAccessToken(TOKEN, opts(fakeTokeninfo(tokenInfo({ email_verified: "false" })))), null);
  assert.equal(await verifyGoogleAccessToken(TOKEN, opts(fakeTokeninfo(tokenInfo({ expires_in: "0" })))), null);
  assert.equal(await verifyGoogleAccessToken(TOKEN, opts(fakeTokeninfo({ error: "invalid_token" }, 400))), null);
  const throwing = (async () => {
    throw new Error("network down");
  }) as unknown as typeof fetch;
  assert.equal(await verifyGoogleAccessToken(TOKEN, opts(throwing)), null);
});

test("caches a good result until five minutes pass, then asks Google again", async () => {
  const calls: string[] = [];
  let now = 1_000_000;
  const opts = {
    clientIds: [CLIENT],
    fetchImpl: fakeTokeninfo(tokenInfo({ expires_in: "7200" }), 200, calls),
    now: () => now,
  };
  await verifyGoogleAccessToken(TOKEN, opts);
  await verifyGoogleAccessToken(TOKEN, opts);
  assert.equal(calls.length, 1);
  now += 5 * 60_000 + 1;
  await verifyGoogleAccessToken(TOKEN, opts);
  assert.equal(calls.length, 2);
});

test("parseClientIds splits, trims and drops empty entries", () => {
  assert.deepEqual(parseClientIds(" a.apps , b.apps,, "), ["a.apps", "b.apps"]);
  assert.deepEqual(parseClientIds(undefined), []);
});
