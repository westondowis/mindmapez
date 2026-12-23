import assert from "node:assert/strict";
import { test } from "node:test";
import { generateConnectorToken, isConnectorToken, parseBearerToken } from "./tokens.ts";

const SECRET = "A".repeat(43);

test("accepts a generated connector token in a Bearer header", () => {
  const { token } = generateConnectorToken();
  assert.equal(parseBearerToken(`Bearer ${token}`), token);
  assert.equal(parseBearerToken(`bearer ${token}`), token);
  assert.equal(parseBearerToken(`Bearer ${token}  `), token);
});

test("rejects REST keys and other mm_ shapes", () => {
  // A REST key is mm_live_ + 43 chars: 51 characters, not the connector's 46.
  assert.equal(parseBearerToken(`Bearer mm_live_${SECRET}`), null);
  assert.equal(parseBearerToken(`Bearer mm_${"A".repeat(42)}`), null, "one char short");
  assert.equal(parseBearerToken(`Bearer mm_${"A".repeat(44)}`), null, "one char long");
  assert.equal(parseBearerToken(`Bearer mm_${"A".repeat(42)}+`), null, "standard base64 is not base64url");
  assert.equal(parseBearerToken(`Bearer mm_${"A".repeat(42)}=`), null, "padding is not allowed");
  assert.equal(parseBearerToken(`Bearer mm_${"A".repeat(42)}!`), null, "punctuation is not allowed");
  assert.equal(parseBearerToken("Bearer mm_notarealtokennotarealtoken"), null, "short legacy-looking token");
});

test("rejects other schemes, missing headers and Google-style tokens", () => {
  const { token } = generateConnectorToken();
  assert.equal(parseBearerToken(`Basic ${token}`), null);
  assert.equal(parseBearerToken(token), null, "no scheme");
  assert.equal(parseBearerToken("Bearer"), null);
  assert.equal(parseBearerToken(`Bearer ${token} extra`), null);
  assert.equal(parseBearerToken("Bearer ya29.a0AfH6SMBx-not-a-connector-token"), null);
  assert.equal(parseBearerToken(null), null);
  assert.equal(parseBearerToken(undefined), null);
  assert.equal(parseBearerToken(""), null);
});

test("isConnectorToken matches only the exact connector shape", () => {
  assert.equal(isConnectorToken(generateConnectorToken().token), true);
  assert.equal(isConnectorToken(`mm_${SECRET}`), true);
  assert.equal(isConnectorToken(`mm_live_${SECRET}`), false);
  assert.equal(isConnectorToken(`mm_${"A".repeat(42)}`), false);
});
