import { test } from "node:test";
import assert from "node:assert/strict";
import { allowsChannel, normalizeCapabilities } from "./capabilities.ts";

test("missing capabilities default to chat only", () => {
  assert.deepEqual(normalizeCapabilities(undefined), ["chat"]);
  assert.deepEqual(normalizeCapabilities(null), ["chat"]);
});

test("keeps known capabilities once, in stable order, dropping unknown ones", () => {
  assert.deepEqual(normalizeCapabilities(["voice", "chat", "chat", "admin", 7]), ["chat", "voice"]);
  assert.deepEqual(normalizeCapabilities(["voice"]), ["voice"]);
});

test("refuses a non-list or a list with nothing usable", () => {
  assert.equal(normalizeCapabilities("chat"), null);
  assert.equal(normalizeCapabilities([]), null);
  assert.equal(normalizeCapabilities(["admin"]), null);
});

test("a channel is allowed only when it was granted", () => {
  assert.equal(allowsChannel(["chat"], "voice"), false);
  assert.equal(allowsChannel(["voice"], "chat"), false);
  assert.equal(allowsChannel(["chat", "voice"], "voice"), true);
  assert.equal(allowsChannel(null, "chat"), false);
  assert.equal(allowsChannel(undefined, "voice"), false);
});
