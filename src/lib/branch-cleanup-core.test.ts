import { test } from "node:test";
import assert from "node:assert/strict";
import { isAutoOnlyBranch, removalCandidates, type BranchRow } from "./branch-cleanup-core.ts";

const row = (over: Partial<BranchRow>): BranchRow => ({ id: "x", name: "X", autoLinks: 0, allLinks: 0, childCount: 0, ...over });

test("a branch filled only by automatic filing is a candidate", () => {
  assert.equal(isAutoOnlyBranch(row({ autoLinks: 2, allLinks: 2 })), true);
});

test("a branch with any hand-filed memory is never a candidate", () => {
  assert.equal(isAutoOnlyBranch(row({ autoLinks: 2, allLinks: 3 })), false);
});

test("a branch with sub-branches is never a candidate, even if all its links are automatic", () => {
  assert.equal(isAutoOnlyBranch(row({ autoLinks: 2, allLinks: 2, childCount: 1 })), false);
});

test("a branch with no memories at all is not a candidate", () => {
  assert.equal(isAutoOnlyBranch(row({ autoLinks: 0, allLinks: 0 })), false);
});

test("candidates are sorted by name", () => {
  const out = removalCandidates([
    row({ id: "b", name: "Fort Worth", autoLinks: 1, allLinks: 1 }),
    row({ id: "a", name: "Dallas", autoLinks: 1, allLinks: 1 }),
    row({ id: "c", name: "Keep me", autoLinks: 1, allLinks: 2 }),
  ]);
  assert.deepEqual(out.map((r) => r.id), ["a", "b"]);
});
