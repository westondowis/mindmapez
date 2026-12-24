import assert from "node:assert/strict";
import test from "node:test";
import { relativeAge, STALE_AFTER_MS, syncStatus } from "./settings-status.ts";

const NOW = Date.parse("2026-12-23T12:00:00.000Z");
const minutesAgo = (m: number) => new Date(NOW - m * 60_000).toISOString();

test("no timestamp, or an unreadable one, shows the idle hint", () => {
  assert.equal(syncStatus(null, NOW).tone, "idle");
  assert.equal(syncStatus(undefined, NOW).tone, "idle");
  assert.equal(syncStatus("not a date", NOW).tone, "idle");
});

test("a recent save reads as ok with a relative time", () => {
  const s = syncStatus(minutesAgo(3), NOW);
  assert.equal(s.tone, "ok");
  assert.equal(s.label, "Saved to your account · 3m ago");
});

test("a save older than a day is stale", () => {
  const s = syncStatus(new Date(NOW - STALE_AFTER_MS - 60_000).toISOString(), NOW);
  assert.equal(s.tone, "stale");
  assert.match(s.label, /^Last saved 1d ago\.$/);
});

test("relativeAge steps from just now to days", () => {
  assert.equal(relativeAge(0), "just now");
  assert.equal(relativeAge(20_000), "just now");
  assert.equal(relativeAge(45_000), "1m ago");
  assert.equal(relativeAge(12 * 60_000), "12m ago");
  assert.equal(relativeAge(3 * 3_600_000), "3h ago");
  assert.equal(relativeAge(2 * 86_400_000), "2d ago");
  assert.equal(relativeAge(-5_000), "just now", "clock skew never shows a negative age");
});
