import assert from "node:assert/strict";
import { test } from "node:test";
import { duplicateSignature, findDuplicateGroups, pickSuggestedPrimary, tagDuplicateKey, type DupTag } from "./tag-duplicates.ts";

const t = (id: string, name: string, n = 1, extra: Partial<DupTag> = {}): DupTag => ({
  id,
  name,
  tier: "secondary",
  isManualOverride: false,
  occurrenceCount: n,
  ...extra,
});

test("spelling variants share one key", () => {
  const keys = ["real estate", "real-estate", "real_estate", "Real  Estate", "realestate", "real.estate"].map(tagDuplicateKey);
  assert.equal(new Set(keys).size, 1);
  assert.notEqual(tagDuplicateKey("real estate"), tagDuplicateKey("real estates"));
  assert.equal(tagDuplicateKey("café"), tagDuplicateKey("cafe"));
  assert.equal(tagDuplicateKey("---"), "");
});

test("groups only tags that collide, and never groups singles", () => {
  const groups = findDuplicateGroups([t("1", "real estate", 5), t("2", "real-estate", 2), t("3", "marketing"), t("4", "seo")]);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0]!.tags.map((x) => x.id), ["1", "2"]);
  assert.deepEqual(findDuplicateGroups([t("1", "a1"), t("2", "b2")]), []);
});

test("a dismissed group stays quiet until a new spelling appears", () => {
  const base = [t("1", "real estate"), t("2", "real-estate")];
  const sig = duplicateSignature(base);
  assert.deepEqual(findDuplicateGroups(base, [sig]), []);
  const grown = [...base, t("3", "real_estate")];
  assert.equal(findDuplicateGroups(grown, [sig]).length, 1);
});

test("suggested primary: most used, then primary tier, then the nicest spelling", () => {
  assert.equal(pickSuggestedPrimary([t("1", "real estate", 2), t("2", "real-estate", 9)]).id, "2");
  assert.equal(pickSuggestedPrimary([t("1", "real-estate", 3), t("2", "real estate", 3)]).id, "2");
  assert.equal(pickSuggestedPrimary([t("1", "real_estate", 3), t("2", "real-estate", 3)]).id, "2");
  assert.equal(pickSuggestedPrimary([t("1", "real estate", 3), t("2", "real-estate", 3, { tier: "primary" })]).id, "2");
});
