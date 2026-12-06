import assert from "node:assert/strict";
import { test } from "node:test";
import { AuthRequestError, describeAuthError, oauthErrorFromSearch } from "./auth-error.ts";

test("a message from the provider is shown verbatim", () => {
  assert.equal(describeAuthError({ message: "Invalid email or password", status: 401 }), "Invalid email or password");
});

test("an empty body names the HTTP status instead of a bare failure", () => {
  assert.equal(
    describeAuthError({ message: "", status: 500, statusText: "Internal Server Error" }),
    "Sign-in failed (HTTP 500 Internal Server Error)",
  );
  assert.equal(describeAuthError({}), "Sign-in failed: no response from the sign-in server");
  assert.equal(describeAuthError(undefined), "Sign-in failed");
  assert.equal(describeAuthError("  "), "Sign-in failed");
});

test("known codes add a plain-language cause", () => {
  assert.match(describeAuthError({ code: "INVALID_ORIGIN", message: "Invalid origin", status: 403 }), /trusted origin/);
  assert.match(describeAuthError({ code: "account_not_linked" }), /different sign-in method/);
});

test("AuthRequestError keeps the payload and never has an empty message", () => {
  const detail = { status: 502 };
  const e = new AuthRequestError(detail);
  assert.equal(e.detail, detail);
  assert.match(e.message, /HTTP 502/);
});

test("OAuth callback errors in the query string are surfaced", () => {
  assert.equal(oauthErrorFromSearch(""), null);
  assert.equal(oauthErrorFromSearch("?foo=1"), null);
  assert.match(oauthErrorFromSearch("?error=state_mismatch") ?? "", /cookies are blocked/);
  assert.equal(oauthErrorFromSearch("?error=server_error&error_description=Broker+down"), "Broker down");
});
